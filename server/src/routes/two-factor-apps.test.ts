import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import {
  createSession, hashPassword, parseCookies, readSession, SESSION_COOKIE, sessionUserId, type SessionInfo,
} from "../auth.js";
import { messageKeyOf } from "../errors.js";
import { Store } from "../store.js";
import { hashRecoveryCode, newTotpSecret, TOTP_STEP_SECONDS, totpAt, totpCounter } from "../totp.js";
import { findUserById, type Role, type TwoFactorApp, type TwoFactorRecord, type UserRecord } from "../users.js";
import { privateAuthResponses, registerAuthRoutes } from "./auth.js";
import type { RouteContext } from "./context.js";

interface Harness {
  base: string;
  dir: string;
  store: Store;
  beforeNextUpdate(run: () => Promise<void>): void;
  close(): Promise<void>;
}

const mount = async (): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-two-factor-apps-"));
  const store = new Store(dir, dir);
  await store.load();
  const update = store.update.bind(store);
  let beforeUpdate: (() => Promise<void>) | undefined;
  store.update = async (mutator) => {
    const run = beforeUpdate;
    beforeUpdate = undefined;
    if (run) await run();
    return update(mutator);
  };
  const currentSession = (req: express.Request): SessionInfo | undefined => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const id = sessionUserId(token);
    const user = id ? findUserById(store.users(), id) : undefined;
    if (!user || user.disabled) return undefined;
    const info = readSession(user.secret, token);
    if (!info || info.userId !== user.id) return undefined;
    return user.revoked?.[info.sid] ? undefined : info;
  };
  const ctx: RouteContext = {
    store,
    needsSetup: () => !store.users().length,
    currentSession,
    currentUser: (req) => {
      const session = currentSession(req);
      return session ? findUserById(store.users(), session.userId) : undefined;
    },
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
  };
  const app = express();
  app.set("trust proxy", true);
  app.use("/api/auth", privateAuthResponses);
  app.use(express.json());
  registerAuthRoutes(app, ctx);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof retryAfterMs === "number" && retryAfterMs > 0) {
      res.setHeader("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    }
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    dir,
    store,
    beforeNextUpdate: (run) => { beforeUpdate = run; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
};

const api = (base: string, pathname: string, init: { method?: string; body?: unknown; cookie?: string; ip?: string } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.cookie ? { cookie: init.cookie } : {}),
      ...(init.ip ? { "x-forwarded-for": init.ip } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const keyOf = async (response: Response) => ((await response.json()) as { messageKey?: string }).messageKey;

interface SeedOptions {
  username?: string;
  id?: string;
  password?: string;
  secret?: string;
  role?: Role;
  child?: boolean;
  twoFactor?: TwoFactorRecord;
}

const seedUser = async (store: Store, options: SeedOptions = {}): Promise<UserRecord> => {
  const record: UserRecord = {
    id: options.id ?? "usr_00000001",
    username: options.username ?? "owner",
    passwordHash: await hashPassword(options.password ?? "current-secret"),
    secret: options.secret ?? "signing-secret",
    role: options.role ?? "user",
    ...(options.child ? { child: true } : {}),
    ...(options.twoFactor ? { twoFactor: options.twoFactor } : {}),
    createdAt: "2026-01-01T00:00:00.000Z",
    permissions: { downloadToLibrary: true, downloadToDevice: true },
    permissionsVersion: 0,
  };
  await store.update((state) => {
    state.users = [...(state.users ?? []), record];
    state.userData = {
      ...(state.userData ?? {}),
      [record.id]: { prefs: {}, favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {} },
    };
  });
  return record;
};

const cookieFor = (user: UserRecord, sid: string) =>
  `${SESSION_COOKIE}=${createSession(user.secret, user.id, Date.now() + 60_000, sid)}`;

const currentCode = (secret: string) => totpAt(secret, totpCounter(Date.now()));
const codeAt = (secret: string, offset: number) => totpAt(secret, totpCounter(Date.now()) + offset);

const wrongCodeFor = (secret: string, lastStep = -1): string => {
  const accepted = new Set([-1, 0, 1]
    .map((offset) => totpCounter(Date.now()) + offset)
    .filter((step) => step > lastStep)
    .map((step) => totpAt(secret, step)));
  let candidate = currentCode(secret);
  while (accepted.has(candidate)) candidate = String((Number(candidate) + 1) % 1_000_000).padStart(6, "0");
  return candidate;
};

const appRecord = (id: string, secret: string, lastStep = -1, name = ""): TwoFactorApp => ({
  id,
  name,
  secret,
  addedAt: "2026-01-01T00:00:00.000Z",
  lastStep,
});

const factorRecord = (apps: TwoFactorApp[], recovery: string[] = []): TwoFactorRecord => ({
  enabledAt: "2026-01-01T00:00:00.000Z",
  apps,
  recovery,
});

const enableTwoFactor = async (
  harness: Harness,
  cookie: string,
  options: { name?: string; password?: string; expectStatus?: number } = {},
): Promise<{ secret: string; recoveryCodes: string[]; cookie: string; response: Response }> => {
  const password = options.password ?? "current-secret";
  const setup = await api(harness.base, "/api/auth/two-factor/setup", {
    method: "POST", cookie, body: { currentPassword: password },
  });
  assert.equal(setup.status, 200);
  const { secret } = await setup.json() as { secret: string };
  const response = await api(harness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie, body: { code: currentCode(secret), ...(options.name === undefined ? {} : { name: options.name }) },
  });
  assert.equal(response.status, options.expectStatus ?? 200);
  const recoveryCodes = response.status === 200
    ? (await response.clone().json() as { recoveryCodes: string[] }).recoveryCodes
    : [];
  const issued = parseCookies(response.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  return { secret, recoveryCodes, cookie: issued ? `${SESSION_COOKIE}=${issued}` : cookie, response };
};

const startCodeSignIn = async (harness: Harness, password = "current-secret", ip = "10.80.0.1"): Promise<string> => {
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password }, ip,
  });
  assert.equal(response.status, 401);
  const body = await response.json() as { messageKey?: string; challenge?: string };
  assert.equal(body.messageKey, "err.secondFactorRequired");
  return body.challenge!;
};

const signInWith = async (harness: Harness, body: Record<string, unknown>, ip = "10.80.0.1") => {
  const challenge = await startCodeSignIn(harness, "current-secret", ip);
  return api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge, ...body }, ip,
  });
};

const withRestrictedMode = async (run: () => Promise<void>): Promise<void> => {
  const previous = process.env.RESTRICTED_MODE;
  process.env.RESTRICTED_MODE = "1";
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.RESTRICTED_MODE;
    else process.env.RESTRICTED_MODE = previous;
  }
};

test("enrolment stores a trimmed optional app name and rejects an invalid name before the code check", async (t) => {
  const namedHarness = await mount();
  t.after(namedHarness.close);
  const namedUser = await seedUser(namedHarness.store);
  const named = await enableTwoFactor(namedHarness, cookieFor(namedUser, "sid-named"), { name: "  Phone  " });
  const namedApp = findUserById(namedHarness.store.users(), namedUser.id)!.twoFactor!.apps[0]!;
  assert.equal(namedApp.name, "Phone");
  assert.equal(namedApp.secret, named.secret);

  const unnamedHarness = await mount();
  t.after(unnamedHarness.close);
  const unnamedUser = await seedUser(unnamedHarness.store, { username: "other" });
  const unnamedCookie = cookieFor(unnamedUser, "sid-unnamed");
  const setup = await api(unnamedHarness.base, "/api/auth/two-factor/setup", {
    method: "POST", cookie: unnamedCookie, body: { currentPassword: "current-secret" },
  });
  const { secret } = await setup.json() as { secret: string };
  const invalid = await api(unnamedHarness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie: unnamedCookie, body: { name: "x".repeat(41), code: currentCode(secret) },
  });
  assert.equal(invalid.status, 400);
  assert.equal(await keyOf(invalid), "err.invalidRequest");
  const enabled = await api(unnamedHarness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie: unnamedCookie, body: { code: currentCode(secret) },
  });
  assert.equal(enabled.status, 200);
  assert.equal(findUserById(unnamedHarness.store.users(), unnamedUser.id)!.twoFactor!.apps[0]!.name, "");
});

test("an added app signs in, replays are refused, removal is isolated and the last app stays", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store);
  const enabled = await enableTwoFactor(harness, cookieFor(owner, "sid-add-flow"), { name: "Phone" });

  const setup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", code: codeAt(enabled.secret, 1) },
  });
  assert.equal(setup.status, 200);
  assert.equal(setup.headers.get("cache-control"), "private, no-store");
  const pending = await setup.json() as { setupId: string; secret: string; otpauthUri: string };
  assert.match(pending.setupId, /^tfs_[0-9a-f]{32}$/);
  assert.match(pending.otpauthUri, /^otpauth:\/\/totp\/Stremio%20Offline:owner\?secret=/);

  // Three codes of one app follow, so the first has to be the step before; the clock must not enter
  // the next step while they are sent.
  const left = TOTP_STEP_SECONDS * 1000 - Date.now() % (TOTP_STEP_SECONDS * 1000);
  if (left < 5000) await new Promise((resolve) => setTimeout(resolve, left + 10));
  const confirmed = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: enabled.cookie,
    body: { setupId: pending.setupId, code: codeAt(pending.secret, -1), name: "Tablet" },
  });
  assert.equal(confirmed.status, 200);
  const confirmedBody = await confirmed.json() as {
    apps: Array<{ id: string; name: string; addedAt: string }>;
  };
  assert.deepEqual(confirmedBody.apps.map((app) => app.name), ["Phone", "Tablet"]);
  const appB = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[1]!;

  const bCode = currentCode(pending.secret);
  const signedIn = await signInWith(harness, { code: bCode });
  assert.equal(signedIn.status, 200);
  const replay = await signInWith(harness, { code: bCode }, "10.80.0.2");
  assert.equal(replay.status, 401);
  assert.equal(await keyOf(replay), "err.badCode");

  const appA = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!;
  const removed = await api(harness.base, `/api/auth/two-factor/apps/${appA.id}`, {
    method: "DELETE",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", recoveryCode: enabled.recoveryCodes[0] },
  });
  assert.equal(removed.status, 200);
  assert.deepEqual((await removed.json() as { apps: Array<{ id: string }> }).apps.map((app) => app.id), [appB.id]);

  const removedCode = await signInWith(harness, { code: codeAt(enabled.secret, 1) }, "10.80.0.3");
  assert.equal(removedCode.status, 401);
  assert.equal(await keyOf(removedCode), "err.badCode");
  const bStillWorks = await signInWith(harness, { code: codeAt(pending.secret, 1) }, "10.80.0.4");
  assert.equal(bStillWorks.status, 200);

  const unknown = await api(harness.base, "/api/auth/two-factor/apps/tfa_deadbeef", {
    method: "DELETE", cookie: enabled.cookie, body: { currentPassword: "current-secret", code: "000000" },
  });
  assert.equal(unknown.status, 404);
  assert.equal(await keyOf(unknown), "err.twoFactorAppMissing");
  const last = await api(harness.base, `/api/auth/two-factor/apps/${appB.id}`, {
    method: "DELETE", cookie: enabled.cookie, body: { currentPassword: "current-secret", code: "000000" },
  });
  assert.equal(last.status, 409);
  assert.equal(await keyOf(last), "err.twoFactorLastApp");
});

test("removing the app that approved an add cancels that add", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store);
  const enabled = await enableTwoFactor(harness, cookieFor(owner, "sid-add-cancel"), { name: "Phone" });

  const tabletSetup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", recoveryCode: enabled.recoveryCodes[0] },
  });
  assert.equal(tabletSetup.status, 200);
  const tablet = await tabletSetup.json() as { setupId: string; secret: string };
  assert.equal((await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: enabled.cookie,
    body: { setupId: tablet.setupId, code: codeAt(tablet.secret, 0), name: "Tablet" },
  })).status, 200);

  // The phone approves a third app, then is reported lost and removed with the tablet.
  const lostSetup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", code: codeAt(enabled.secret, 1) },
  });
  assert.equal(lostSetup.status, 200);
  const lost = await lostSetup.json() as { setupId: string; secret: string };
  const phone = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!;
  const removed = await api(harness.base, `/api/auth/two-factor/apps/${phone.id}`, {
    method: "DELETE",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", code: codeAt(tablet.secret, 1) },
  });
  assert.equal(removed.status, 200);
  const before = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps.map((app) => app.id);

  const late = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: enabled.cookie,
    body: { setupId: lost.setupId, code: codeAt(lost.secret, 0), name: "Intruder" },
  });
  assert.equal(late.status, 410);
  assert.equal(await keyOf(late), "err.twoFactorSetupExpired");
  assert.deepEqual(findUserById(harness.store.users(), owner.id)!.twoFactor!.apps.map((app) => app.id), before);
});

test("duplicate stored IDs are repaired on reload and removal preserves the other app", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const first = appRecord("tfa_00000001", newTotpSecret());
  const second = { ...first, secret: newTotpSecret(), lastStep: 42 };
  const recoveryCode = "ABCDE-FGHIJ";
  const factor = factorRecord([first, second], [hashRecoveryCode(recoveryCode)]);
  const user = await seedUser(harness.store, { twoFactor: factor });
  const remove = (id: string) => api(harness.base, `/api/auth/two-factor/apps/${id}`, {
    method: "DELETE", cookie: cookieFor(user, "remove"), body: { currentPassword: "current-secret", recoveryCode },
  });

  assert.equal((await remove(first.id)).status, 409);
  assert.deepEqual(findUserById(harness.store.users(), user.id)?.twoFactor, factor);

  await harness.store.load();
  const repaired = findUserById(harness.store.users(), user.id)!.twoFactor!.apps;
  assert.deepEqual(repaired[0], first);
  assert.notEqual(repaired[1]!.id, first.id);
  assert.deepEqual(repaired[1], { ...second, id: repaired[1]!.id });
  await harness.store.load();
  assert.deepEqual(findUserById(harness.store.users(), user.id)!.twoFactor!.apps, repaired);
  assert.equal((await remove(first.id)).status, 200);
  assert.deepEqual(findUserById(harness.store.users(), user.id)!.twoFactor!.apps, [repaired[1]]);
});

test("starting an add requires a factor and spends a recovery code even without confirmation", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store);
  const enabled = await enableTwoFactor(harness, cookieFor(owner, "sid-add-factor"), { name: "Phone" });

  const noCode = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST", cookie: enabled.cookie, body: { currentPassword: "current-secret" },
  });
  assert.equal(noCode.status, 400);
  assert.equal(await keyOf(noCode), "err.codeRequired");
  const validAfterNoCode = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST", cookie: enabled.cookie, body: { currentPassword: "current-secret", code: codeAt(enabled.secret, 1) },
  });
  assert.equal(validAfterNoCode.status, 200);

  const recoveryHarness = await mount();
  t.after(recoveryHarness.close);
  const recoveryOwner = await seedUser(recoveryHarness.store, { username: "recovery" });
  const recoveryEnabled = await enableTwoFactor(recoveryHarness, cookieFor(recoveryOwner, "sid-add-recovery"), { name: "Phone" });
  const recoverySetup = await api(recoveryHarness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: recoveryEnabled.cookie,
    body: { currentPassword: "current-secret", recoveryCode: recoveryEnabled.recoveryCodes[0] },
  });
  assert.equal(recoverySetup.status, 200);
  const status = await api(recoveryHarness.base, "/api/auth/two-factor", { cookie: recoveryEnabled.cookie });
  const statusBody = await status.json() as { recoveryCodesLeft: number };
  assert.equal(statusBody.recoveryCodesLeft, 9);
});

test("the app cap is checked before spending and again before confirmation", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const recoveryCode = "ABCDE-FGHJK";
  const secrets = Array.from({ length: 5 }, () => newTotpSecret());
  const fullOwner = await seedUser(harness.store, {
    username: "full",
    twoFactor: factorRecord(
      secrets.map((secret, index) => appRecord(`tfa_0000000${index}`, secret)),
      [hashRecoveryCode(recoveryCode)],
    ),
  });
  const fullCookie = cookieFor(fullOwner, "sid-full");
  const fullSetup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST", cookie: fullCookie, body: { currentPassword: "current-secret", recoveryCode },
  });
  assert.equal(fullSetup.status, 409);
  assert.equal(await keyOf(fullSetup), "err.twoFactorAppLimit");
  const fullStatus = await api(harness.base, "/api/auth/two-factor", { cookie: fullCookie });
  assert.equal((await fullStatus.json() as { recoveryCodesLeft: number }).recoveryCodesLeft, 1);

  const fourSecrets = secrets.slice(0, 4);
  const fourOwner = await seedUser(harness.store, {
    id: "usr_00000002",
    username: "four",
    twoFactor: factorRecord(fourSecrets.map((secret, index) => appRecord(`tfa_1000000${index}`, secret))),
  });
  const fourCookie = cookieFor(fourOwner, "sid-four");
  const setup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: fourCookie,
    body: { currentPassword: "current-secret", code: currentCode(fourSecrets[0]!) },
  });
  const pending = await setup.json() as { setupId: string; secret: string };
  harness.beforeNextUpdate(async () => {
    const baseUpdate = (harness.store.update as typeof harness.store.update);
    await baseUpdate((state) => {
      state.users = (state.users ?? []).map((user) => user.id === fourOwner.id ? {
        ...user,
        twoFactor: {
          ...user.twoFactor!,
          apps: [...user.twoFactor!.apps, appRecord("tfa_10000005", newTotpSecret())],
        },
      } : user);
    });
  });
  const capped = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST", cookie: fourCookie, body: { setupId: pending.setupId, code: currentCode(pending.secret), name: "Fifth" },
  });
  assert.equal(capped.status, 409);
  assert.equal(await keyOf(capped), "err.twoFactorAppLimit");
});

test("concurrent, replaced and retryable add setups retain exactly one usable pending entry", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store);
  const enabled = await enableTwoFactor(harness, cookieFor(owner, "sid-sequential"), { name: "Phone" });

  const concurrentSetup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", recoveryCode: enabled.recoveryCodes[0] },
  });
  const concurrentPending = await concurrentSetup.json() as { setupId: string; secret: string };
  const concurrentCode = codeAt(concurrentPending.secret, 0);
  const requests = await Promise.all([1, 2].map(() => api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: enabled.cookie,
    body: { setupId: concurrentPending.setupId, code: concurrentCode, name: "Tablet" },
  })));
  assert.deepEqual(requests.map((response) => response.status).sort(), [200, 410]);
  const failed = requests.find((response) => response.status === 410)!;
  assert.equal(await keyOf(failed), "err.twoFactorSetupExpired");

  const oldSetup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", recoveryCode: enabled.recoveryCodes[1] },
  });
  const oldPending = await oldSetup.json() as { setupId: string; secret: string };
  const replacement = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", recoveryCode: enabled.recoveryCodes[2] },
  });
  const replacementPending = await replacement.json() as { setupId: string; secret: string };
  const stale = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: enabled.cookie,
    body: { setupId: oldPending.setupId, code: currentCode(oldPending.secret), name: "Stale" },
  });
  assert.equal(stale.status, 410);
  assert.equal(await keyOf(stale), "err.twoFactorSetupExpired");
  const replacementConfirmed = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: enabled.cookie,
    body: { setupId: replacementPending.setupId, code: currentCode(replacementPending.secret), name: "New" },
  });
  assert.equal(replacementConfirmed.status, 200);

  const retryableSetup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: enabled.cookie,
    body: { currentPassword: "current-secret", recoveryCode: enabled.recoveryCodes[3] },
  });
  const retryablePending = await retryableSetup.json() as { setupId: string; secret: string };
  const wrong = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: enabled.cookie,
    body: { setupId: retryablePending.setupId, code: wrongCodeFor(retryablePending.secret), name: "Retry" },
  });
  assert.equal(wrong.status, 400);
  assert.equal(await keyOf(wrong), "err.badCode");
  const retried = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: enabled.cookie,
    body: { setupId: retryablePending.setupId, code: currentCode(retryablePending.secret), name: "Retry" },
  });
  assert.equal(retried.status, 200);
});

test("first enrolment and an added-app setup keep separate pending secrets", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const first = await seedUser(harness.store, { username: "first" });
  const second = await seedUser(harness.store, {
    id: "usr_00000002",
    username: "second",
    secret: "second-signing-secret",
    twoFactor: factorRecord([appRecord("tfa_00000001", newTotpSecret())]),
  });
  const firstSetup = await api(harness.base, "/api/auth/two-factor/setup", {
    method: "POST", cookie: cookieFor(first, "sid-first-enrol"), body: { currentPassword: "current-secret" },
  });
  const firstPending = await firstSetup.json() as { secret: string };
  const secondApp = findUserById(harness.store.users(), second.id)!.twoFactor!.apps[0]!;
  const addSetup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie: cookieFor(second, "sid-second-add"),
    body: { currentPassword: "current-secret", code: currentCode(secondApp.secret) },
  });
  const addPending = await addSetup.json() as { setupId: string; secret: string };
  const added = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie: cookieFor(second, "sid-second-add"),
    body: { setupId: addPending.setupId, code: currentCode(addPending.secret), name: "Second" },
  });
  assert.equal(added.status, 200);
  const enabled = await api(harness.base, "/api/auth/two-factor/enable", {
    method: "POST",
    cookie: cookieFor(first, "sid-first-enrol"),
    body: { code: currentCode(firstPending.secret) },
  });
  assert.equal(enabled.status, 200);
  assert.equal(findUserById(harness.store.users(), first.id)!.twoFactor!.apps[0]!.secret, firstPending.secret);
  assert.equal(findUserById(harness.store.users(), second.id)!.twoFactor!.apps[1]!.secret, addPending.secret);
});

test("status answers expose only public app metadata, including the setup-required disabled shape", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const user = await seedUser(harness.store);
  const disabled = await api(harness.base, "/api/auth/two-factor", { cookie: cookieFor(user, "sid-status-off") });
  assert.equal(disabled.status, 200);
  assert.deepEqual(await disabled.json(), { enabled: false, required: false, apps: [] });

  await harness.store.update((state) => {
    state.settings.requireAdminTwoFactor = true;
    state.users = (state.users ?? []).map((entry) => entry.id === user.id ? { ...entry, role: "admin" } : entry);
  });
  const gated = await api(harness.base, "/api/auth/two-factor", { cookie: cookieFor(user, "sid-status-gated") });
  assert.equal(gated.status, 200);
  assert.deepEqual(await gated.json(), { enabled: false, required: true, apps: [] });

  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((entry) => entry.id === user.id ? {
      ...entry,
      twoFactor: factorRecord([appRecord("tfa_12345678", "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", 1, "Phone")], ["a".repeat(64)]),
    } : entry);
  });
  const enabled = await api(harness.base, "/api/auth/two-factor", { cookie: cookieFor(user, "sid-status-on") });
  const text = await enabled.text();
  assert.equal(text.includes("secret"), false);
  assert.equal(text.includes("lastStep"), false);
  assert.deepEqual(JSON.parse(text), {
    enabled: true,
    required: true,
    enabledAt: "2026-01-01T00:00:00.000Z",
    recoveryCodesLeft: 1,
    apps: [{ id: "tfa_12345678", name: "Phone", addedAt: "2026-01-01T00:00:00.000Z" }],
  });
});

test("all app routes refuse children, accounts without two-factor and restricted mode", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const child = await seedUser(harness.store, {
    username: "child",
    child: true,
    twoFactor: factorRecord([
      appRecord("tfa_00000001", newTotpSecret()),
      appRecord("tfa_00000002", newTotpSecret()),
    ]),
  });
  const childCookie = cookieFor(child, "sid-gates-child");
  for (const request of [
    ["POST", "/api/auth/two-factor/apps/setup", { currentPassword: "current-secret", code: "000000" }],
    ["POST", "/api/auth/two-factor/apps", { setupId: "tfs_missing", code: "000000", name: "App" }],
    ["DELETE", "/api/auth/two-factor/apps/tfa_00000001", { currentPassword: "current-secret", code: "000000" }],
  ] as const) {
    const refused = await api(harness.base, request[1], { method: request[0], cookie: childCookie, body: request[2] });
    assert.equal(refused.status, 403, request[1]);
    assert.equal(await keyOf(refused), "err.twoFactorNotForChild");
  }

  const plain = await seedUser(harness.store, { id: "usr_00000002", username: "plain" });
  const plainCookie = cookieFor(plain, "sid-gates-off");
  for (const request of [
    ["POST", "/api/auth/two-factor/apps/setup", { currentPassword: "current-secret" }],
    ["POST", "/api/auth/two-factor/apps", { setupId: "tfs_missing", code: "000000", name: "App" }],
    ["DELETE", "/api/auth/two-factor/apps/tfa_missing", {}],
  ] as const) {
    const refused = await api(harness.base, request[1], { method: request[0], cookie: plainCookie, body: request[2] });
    assert.equal(refused.status, 409, request[1]);
    assert.equal(await keyOf(refused), "err.twoFactorOff");
  }

  const restrictedUser = await seedUser(harness.store, {
    id: "usr_00000003",
    username: "restricted",
    twoFactor: factorRecord([
      appRecord("tfa_00000003", newTotpSecret()),
      appRecord("tfa_00000004", newTotpSecret()),
    ]),
  });
  await withRestrictedMode(async () => {
    const restrictedCookie = cookieFor(restrictedUser, "sid-gates-restricted");
    for (const request of [
      ["POST", "/api/auth/two-factor/apps/setup", { currentPassword: "current-secret", code: "000000" }],
      ["POST", "/api/auth/two-factor/apps", { setupId: "tfs_missing", code: "000000", name: "App" }],
      ["DELETE", "/api/auth/two-factor/apps/tfa_00000003", { currentPassword: "current-secret", code: "000000" }],
    ] as const) {
      const refused = await api(harness.base, request[1], { method: request[0], cookie: restrictedCookie, body: request[2] });
      assert.equal(refused.status, 403, request[1]);
      assert.equal(await keyOf(refused), "err.restricted");
    }
  });
});

test("wrong passwords and wrong app codes on every applicable new route trigger the account pause", async (t) => {
  const wrongPasswordHarness = await mount();
  t.after(wrongPasswordHarness.close);
  const wrongPasswordOwner = await seedUser(wrongPasswordHarness.store, {
    twoFactor: factorRecord([
      appRecord("tfa_00000001", newTotpSecret()),
      appRecord("tfa_00000002", newTotpSecret()),
    ]),
  });
  const wrongPasswordCookie = cookieFor(wrongPasswordOwner, "sid-wrong-password");
  const wrongPasswordDelete = await seedUser(wrongPasswordHarness.store, {
    id: "usr_00000002",
    username: "delete-owner",
    twoFactor: factorRecord([
      appRecord("tfa_00000003", newTotpSecret()),
      appRecord("tfa_00000004", newTotpSecret()),
    ]),
  });
  const wrongPasswordDeleteCookie = cookieFor(wrongPasswordDelete, "sid-wrong-password-delete");
  for (const request of [
    { pathname: "/api/auth/two-factor/apps/setup", method: "POST", cookie: wrongPasswordCookie },
    { pathname: "/api/auth/two-factor/apps/tfa_00000003", method: "DELETE", cookie: wrongPasswordDeleteCookie },
  ]) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await api(wrongPasswordHarness.base, request.pathname, {
        method: request.method,
        cookie: request.cookie,
        body: { currentPassword: "wrong" },
      });
      assert.equal(response.status, 400, request.pathname);
      assert.equal(await keyOf(response), "err.wrongCurrentPassword");
    }
    const blocked = await api(wrongPasswordHarness.base, request.pathname, {
      method: request.method,
      cookie: request.cookie,
      body: { currentPassword: "wrong" },
    });
    assert.equal(blocked.status, 429, request.pathname);
  }

  const setupHarness = await mount();
  t.after(setupHarness.close);
  const setupOwner = await seedUser(setupHarness.store);
  const setupEnabled = await enableTwoFactor(setupHarness, cookieFor(setupOwner, "sid-wrong-setup"), { name: "Phone" });
  const wrongSetupCode = wrongCodeFor(setupEnabled.secret);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(setupHarness.base, "/api/auth/two-factor/apps/setup", {
      method: "POST", cookie: setupEnabled.cookie, body: { currentPassword: "current-secret", code: wrongSetupCode },
    });
    assert.equal(response.status, 400);
  }
  const setupBlocked = await api(setupHarness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST", cookie: setupEnabled.cookie, body: { currentPassword: "current-secret", code: currentCode(setupEnabled.secret) },
  });
  assert.equal(setupBlocked.status, 429);

  const confirmHarness = await mount();
  t.after(confirmHarness.close);
  const confirmOwner = await seedUser(confirmHarness.store);
  const confirmEnabled = await enableTwoFactor(confirmHarness, cookieFor(confirmOwner, "sid-wrong-confirm"), { name: "Phone" });
  const pendingResponse = await api(confirmHarness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST", cookie: confirmEnabled.cookie, body: { currentPassword: "current-secret", code: codeAt(confirmEnabled.secret, 1) },
  });
  const pending = await pendingResponse.json() as { setupId: string; secret: string };
  const wrongConfirm = wrongCodeFor(pending.secret);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(confirmHarness.base, "/api/auth/two-factor/apps", {
      method: "POST", cookie: confirmEnabled.cookie,
      body: { setupId: pending.setupId, code: wrongConfirm, name: "Tablet" },
    });
    assert.equal(response.status, 400);
  }
  const confirmBlocked = await api(confirmHarness.base, "/api/auth/two-factor/apps", {
    method: "POST", cookie: confirmEnabled.cookie,
    body: { setupId: pending.setupId, code: currentCode(pending.secret), name: "Tablet" },
  });
  assert.equal(confirmBlocked.status, 429);

  const deleteHarness = await mount();
  t.after(deleteHarness.close);
  const deleteApps = [appRecord("tfa_00000001", newTotpSecret()), appRecord("tfa_00000002", newTotpSecret())];
  const deleteOwner = await seedUser(deleteHarness.store, { twoFactor: factorRecord(deleteApps) });
  const deleteCookie = cookieFor(deleteOwner, "sid-wrong-delete");
  const wrongDelete = wrongCodeFor(deleteApps[0]!.secret, deleteApps[0]!.lastStep);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(deleteHarness.base, "/api/auth/two-factor/apps/tfa_00000001", {
      method: "DELETE", cookie: deleteCookie, body: { currentPassword: "current-secret", code: wrongDelete },
    });
    assert.equal(response.status, 400);
  }
  const deleteBlocked = await api(deleteHarness.base, "/api/auth/two-factor/apps/tfa_00000001", {
    method: "DELETE", cookie: deleteCookie, body: { currentPassword: "current-secret", code: currentCode(deleteApps[0]!.secret) },
  });
  assert.equal(deleteBlocked.status, 429);
});

test("a confirmation that waits in the write queue past the setup's end is refused", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store);
  const enabled = await enableTwoFactor(harness, cookieFor(owner, "sid-expiry-queue"), { name: "Phone" });
  const cookie = enabled.cookie;
  const setup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie,
    body: { currentPassword: "current-secret", code: codeAt(enabled.secret, 1) },
  });
  assert.equal(setup.status, 200);
  const pending = await setup.json() as { setupId: string; secret: string };
  const later = Date.now() + 10 * 60_000 + 1_000;
  harness.beforeNextUpdate(async () => {
    // The setup runs out while the confirmation waits for its write.
    t.mock.method(Date, "now", () => later);
  });
  const late = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie,
    body: { setupId: pending.setupId, code: totpAt(pending.secret, totpCounter(later)), name: "Tablet" },
  });
  assert.equal(late.status, 410);
  assert.equal(await keyOf(late), "err.twoFactorSetupExpired");
  assert.equal(findUserById(harness.store.users(), owner.id)!.twoFactor!.apps.length, 1);
});
