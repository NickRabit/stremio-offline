import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import express from "express";
import {
  createSession, hashPassword, parseCookies, readSession, SESSION_COOKIE, sessionUserId, type SessionInfo,
} from "../auth.js";
import { desktopRecoveryDigest } from "../desktop-recovery.js";
import { deviceKeyOf, secretTag as deviceSecretTag } from "../devices.js";
import { applyEnvPasswordReset } from "../env-reset.js";
import { roleMiddleware } from "../roles.js";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
import { defaultInstanceSettings, Store, type State } from "../store.js";
import { hashRecoveryCode, newTotpSecret, totpAt, totpCounter } from "../totp.js";
import {
  emptyUserData, findUserById, newUserPermissions, type Role, type TwoFactorRecord, type UserRecord,
} from "../users.js";
import type { RouteContext } from "../routes/context.js";
import { registerAuthRoutes } from "../routes/auth.js";
import { registerNotificationRoutes } from "../routes/notifications.js";
import { registerProfilesRoutes } from "../routes/profiles.js";
import { registerUsersRoutes } from "../routes/users.js";
import type { OutgoingMessage, NotificationTransport, TransportResult } from "./sender.js";
import { NotificationStore, type DestinationRow, type NtfyChannel } from "./store.js";
import { SecurityNotifier, securityFingerprint, type SecurityChange } from "./security-events.js";
import { defaultPrefs } from "./types.js";

const A = "usr_00000001";
const B = "usr_00000002";
const C = "usr_00000003";
const PASSWORD = "current-password-314159";
const NOW = Date.parse("2026-11-30T23:00:00.000Z");
const RECOVERY_CODE = "ABCDE-FGHIJ";

const user = (id: string, username: string, role: Role, over: Partial<UserRecord> = {}): UserRecord => ({
  id,
  username,
  passwordHash: "",
  secret: `secret-${id}`,
  role,
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
  ...over,
});

const twoFactor = (
  apps: Array<{ id: string; secret: string; lastStep?: number }>,
  recovery = [hashRecoveryCode(RECOVERY_CODE)],
): TwoFactorRecord => ({
  enabledAt: "2026-01-01T00:00:00.000Z",
  apps: apps.map((app) => ({
    id: app.id,
    name: "",
    secret: app.secret,
    addedAt: "2026-01-01T00:00:00.000Z",
    lastStep: app.lastStep ?? -1,
  })),
  recovery,
});

const account = (id: string, username: string, role: Role) =>
  user(id, username, role);

const currentCode = (secret: string) => totpAt(secret, totpCounter(Date.now()));
const codeAt = (secret: string, offset: number) => totpAt(secret, totpCounter(Date.now()) + offset);

interface CoreFixture {
  directory: string;
  database: AppDatabase;
  users: UserRecord[];
  notifications: NotificationStore;
  security: SecurityNotifier;
  sent: Array<{
    destination: DestinationRow;
    message: OutgoingMessage;
    channel?: NtfyChannel;
    destinationPresent?: boolean;
  }>;
  setTransportResult(result: TransportResult): void;
  close(): Promise<void>;
}

async function coreFixture(
  t: TestContext,
  options: {
    users?: UserRecord[];
    destinations?: Array<{ id: string; owner: string; topic?: string | null }>;
    now?: number;
  } = {},
): Promise<CoreFixture> {
  const directory = await mkdtemp(path.join(tmpdir(), "security-events-"));
  const database = await openAppDatabase({ dataDir: directory });
  const users = options.users ?? [
    user(A, "ada", "admin"),
    user(B, "bea", "admin"),
  ];
  const destinations: Array<{ id: string; owner: string; topic?: string | null }> = options.destinations ?? users
    .filter((candidate) => candidate.role === "admin")
    .map((candidate) => ({ id: `dest-${candidate.id}`, owner: candidate.id }));
  for (const destination of destinations) {
    await database.run(
      "INSERT INTO notification_destinations (id, owner, kind, detail, topic, disabled_reason, created_at) VALUES (?, ?, 'ntfy', 'titles', ?, NULL, ?)",
      [destination.id, destination.owner, destination.topic ?? "abcdefghijklmnopqrstuvwxyz", new Date(NOW).toISOString()],
    );
  }
  let eventId = 0;
  const notifications = new NotificationStore({
    database,
    users: () => users,
    now: () => options.now ?? NOW,
    timeZone: () => "UTC",
    newId: () => `event-${++eventId}`,
  });
  await notifications.load();
  const sent: CoreFixture["sent"] = [];
  let transportResult: TransportResult = { ok: true };
  const transports: Record<string, NotificationTransport> = {
    ntfy: {
      async send(destination, message) {
        sent.push({ destination, message });
        return transportResult;
      },
    },
  };
  let intentId = 0;
  const security = new SecurityNotifier({
    database,
    notifications,
    users: () => users,
    settings: () => ({}),
    transports,
    language: () => "en",
    now: () => options.now ?? NOW,
    newId: () => `intent-${++intentId}`,
  });
  t.after(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    database,
    users,
    notifications,
    security,
    sent,
    setTransportResult(result) {
      transportResult = result;
    },
    close: async () => {
      await database.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const eventRows = (database: AppDatabase) => database.all<{
  owner: string;
  kind: string;
  subject: string;
  dedupe_key: string;
}>(`SELECT owner, kind, subject, dedupe_key FROM notification_events ORDER BY owner, created_at`);

const intentRows = (database: AppDatabase) => database.all<{
  id: string;
  change: string;
  account: string;
  fingerprint: string;
}>(`SELECT id, change, account, fingerprint FROM security_intents ORDER BY id`);

const recoveryHashes = (seed: string) =>
  Array.from({ length: 10 }, (_, index) =>
    createHash("sha256").update(`${seed}-${index}`).digest("hex"));

test("a committed change is recovered once when staging failed", async (t) => {
  const fixture = await coreFixture(t);
  const originalBatch = fixture.database.batch.bind(fixture.database);
  let fail = true;
  fixture.database.batch = async (statements) => {
    if (fail) {
      fail = false;
      throw new Error("staging failed");
    }
    return originalBatch(statements);
  };

  const result = await fixture.security.around({ change: "passwordChanged", accountId: A }, async () => {
    fixture.users[0] = { ...fixture.users[0]!, passwordHash: "changed-hash" };
    return "written";
  });
  assert.equal(result, "written");
  assert.equal((await intentRows(fixture.database)).length, 1);
  assert.equal((await eventRows(fixture.database)).length, 0);

  const restarted = new SecurityNotifier({
    database: fixture.database,
    notifications: fixture.notifications,
    users: () => fixture.users,
    settings: () => ({}),
    transports: {},
    language: () => "en",
    newId: () => `recovered-${Math.random()}`,
  });
  await restarted.recover();
  assert.equal((await intentRows(fixture.database)).length, 0);
  assert.deepEqual((await eventRows(fixture.database)).map((row) => row.owner), [A, B]);

  await restarted.recover();
  assert.equal((await eventRows(fixture.database)).length, 2);
});

test("regenerated recovery codes are recovered even when the count stays ten", async (t) => {
  const original = recoveryHashes("original");
  const replacements = recoveryHashes("replacement");
  assert.equal(original.length, replacements.length);
  const fixture = await coreFixture(t, {
    users: [
      user(A, "ada", "admin", {
        twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }], original),
      }),
      user(B, "bea", "admin"),
    ],
  });
  const before = securityFingerprint("recoveryCodes", fixture.users[0], false);
  const originalBatch = fixture.database.batch.bind(fixture.database);
  let fail = true;
  fixture.database.batch = async (statements) => {
    if (fail) {
      fail = false;
      throw new Error("staging failed");
    }
    return originalBatch(statements);
  };

  await fixture.security.around({ change: "recoveryCodes", accountId: A }, async () => {
    fixture.users[0] = {
      ...fixture.users[0]!,
      twoFactor: { ...fixture.users[0]!.twoFactor!, recovery: replacements },
    };
  });
  assert.equal(fixture.users[0]!.twoFactor!.recovery.length, 10);
  assert.notEqual(securityFingerprint("recoveryCodes", fixture.users[0], false), before);
  assert.equal((await intentRows(fixture.database)).length, 1);

  const restarted = new SecurityNotifier({
    database: fixture.database,
    notifications: fixture.notifications,
    users: () => fixture.users,
    settings: () => ({}),
    transports: {},
    language: () => "en",
    newId: () => `recovered-${Math.random()}`,
  });
  await restarted.recover();
  const rows = await eventRows(fixture.database);
  assert.deepEqual(rows.map((row) => row.owner), [A, B]);
  assert.ok(rows.every((row) => row.kind === "security.adminSignIn"));
  assert.ok(rows.every((row) => JSON.parse(row.subject).change === "recoveryCodes"));
  assert.deepEqual(await intentRows(fixture.database), []);
});

test("a change that throws leaves neither an intent nor an event", async (t) => {
  const fixture = await coreFixture(t);
  const failure = new Error("not written");
  await assert.rejects(
    fixture.security.around({ change: "passwordChanged", accountId: A }, async () => { throw failure; }),
    failure,
  );
  assert.deepEqual(await intentRows(fixture.database), []);
  assert.deepEqual(await eventRows(fixture.database), []);
});

test("an unchanged intent is dropped at recovery", async (t) => {
  const fixture = await coreFixture(t);
  await fixture.database.run(
    "INSERT INTO security_intents (id, change, account, fingerprint, created_at) VALUES (?, ?, ?, ?, ?)",
    ["unchanged", "passwordChanged", A, securityFingerprint("passwordChanged", fixture.users[0], false), new Date(NOW).toISOString()],
  );
  await fixture.security.recover();
  assert.deepEqual(await intentRows(fixture.database), []);
  assert.deepEqual(await eventRows(fixture.database), []);
});

test("recovery ignores another change that landed on the same account", async (t) => {
  const fixture = await coreFixture(t, {
    users: [
      user(A, "ada", "admin", {
        twoFactor: twoFactor([
          { id: "tfa_00000001", secret: newTotpSecret() },
          { id: "tfa_00000002", secret: newTotpSecret() },
        ]),
      }),
      user(B, "bea", "admin"),
    ],
  });
  // The password change is announced, an app removal lands, and the server stops before the
  // password is written.
  await fixture.database.run(
    "INSERT INTO security_intents (id, change, account, fingerprint, created_at) VALUES (?, ?, ?, ?, ?)",
    ["password", "passwordChanged", A, securityFingerprint("passwordChanged", fixture.users[0], false), new Date(NOW).toISOString()],
  );
  fixture.users[0] = {
    ...fixture.users[0]!,
    twoFactor: { ...fixture.users[0]!.twoFactor!, apps: fixture.users[0]!.twoFactor!.apps.slice(1) },
  };
  await fixture.security.recover();
  assert.deepEqual(await intentRows(fixture.database), []);
  assert.deepEqual(await eventRows(fixture.database), []);
});

test("without notification storage around only runs the change", async () => {
  const notifications = new NotificationStore({
    database: undefined,
    users: () => [{ id: A, role: "admin" }],
    now: () => NOW,
    timeZone: () => "UTC",
  });
  const security = new SecurityNotifier({
    database: undefined,
    notifications,
    users: () => [{ id: A, role: "admin" } as UserRecord],
    settings: () => ({}),
    transports: {},
    language: () => "en",
  });
  let ran = 0;
  await security.around({ change: "adminCreated", accountId: "usr_missing" }, async () => {
    ran += 1;
  });
  assert.equal(ran, 1);
});

test("farewell writes nothing and sends the current destination and language", async (t) => {
  const fixture = await coreFixture(t);
  const destination: DestinationRow = {
    id: "old",
    owner: A,
    kind: "ntfy",
    detail: "titles",
    topic: "old-topic",
    endpoint: null,
    data: null,
    disabledReason: null,
  };
  await fixture.security.farewell("topicRegenerated", [destination]);
  assert.equal(fixture.sent.length, 1);
  assert.equal(fixture.sent[0]!.destination.topic, "old-topic");
  assert.equal(fixture.sent[0]!.message.kind, "security.adminSignIn");
  assert.equal(fixture.sent[0]!.message.urgent, true);
  assert.ok(fixture.sent[0]!.message.body.startsWith("The ntfy address of an administrator account was replaced."));
  assert.equal((await fixture.database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_events"))?.count, 0);
});

test("farewell skips wake transports", async (t) => {
  const fixture = await coreFixture(t);
  const sends: OutgoingMessage[] = [];
  const security = new SecurityNotifier({
    database: fixture.database,
    notifications: fixture.notifications,
    users: () => fixture.users,
    settings: () => ({}),
    transports: {
      ntfy: {
        wake: true,
        send: async (_destination, message) => {
          sends.push(message);
          return { ok: true };
        },
      },
    },
    language: () => "en",
  });
  await security.farewell("channelChanged", [{
    id: "wake",
    owner: A,
    kind: "ntfy",
    detail: "titles",
    topic: "topic",
    endpoint: null,
    data: null,
    disabledReason: null,
  }]);
  assert.deepEqual(sends, []);
});

test("a farewell transport that never resolves is bounded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const notifications = new NotificationStore({
    database: undefined,
    users: () => [],
    now: () => NOW,
    timeZone: () => "UTC",
  });
  const security = new SecurityNotifier({
    database: undefined,
    notifications,
    users: () => [],
    settings: () => ({}),
    transports: { ntfy: { send: () => new Promise(() => undefined) } },
    language: () => "en",
  });
  const pending = security.farewell("channelChanged", [{
    id: "old",
    owner: A,
    kind: "ntfy",
    detail: "titles",
    topic: "old-topic",
    endpoint: null,
    data: null,
    disabledReason: null,
  }]);
  await Promise.resolve();
  t.mock.timers.tick(5_000);
  await pending;
});

interface RouteHarness extends CoreFixture {
  base: string;
  store: Store;
  cookie(id: string): string;
}

async function routeFixture(
  t: TestContext,
  options: {
    users: UserRecord[];
    destinations?: Array<{ id: string; owner: string; topic?: string | null }>;
    ntfy?: Partial<NtfyChannel>;
    requireTwoFactor?: boolean;
  },
): Promise<RouteHarness> {
  const directory = await mkdtemp(path.join(tmpdir(), "security-routes-"));
  const passwordHash = await hashPassword(PASSWORD);
  const users = options.users.map((entry) => ({ ...entry, passwordHash }));
  const state: State = {
    schemaVersion: 3,
    addons: [],
    settings: { ...defaultInstanceSettings(), ...(options.requireTwoFactor ? { requireAdminTwoFactor: true } : {}) },
    defaultsInstalled: true,
    users,
    userData: Object.fromEntries(users.map((entry) => [entry.id, emptyUserData()])),
    libraries: [],
    mediaConnections: [],
    remoteLibraries: [],
  };
  await writeFile(path.join(directory, "state.json"), JSON.stringify(state));
  const store = new Store(directory, directory);
  await store.load();
  const database = await openAppDatabase({ dataDir: directory });
  const destinations = options.destinations ?? [
    { id: "dest-a", owner: A, topic: "aaaaaaaaaaaaaaaaaaaaaaaaaa" },
    { id: "dest-b", owner: B, topic: "bbbbbbbbbbbbbbbbbbbbbbbbbb" },
  ];
  for (const destination of destinations) {
    await database.run(
      "INSERT INTO notification_destinations (id, owner, kind, detail, topic, disabled_reason, created_at) VALUES (?, ?, 'ntfy', 'titles', ?, NULL, ?)",
      [destination.id, destination.owner, destination.topic ?? "abcdefghijklmnopqrstuvwxyz", new Date(NOW).toISOString()],
    );
  }
  let eventId = 0;
  const notifications = new NotificationStore({
    database,
    users: () => store.users(),
    now: () => NOW,
    timeZone: () => "UTC",
    newId: () => `event-${++eventId}`,
  });
  await notifications.load();
  await notifications.saveNtfyChannel(options.ntfy ?? {
    enabled: true,
    server: "https://ntfy.example",
  });
  const sent: RouteHarness["sent"] = [];
  const transports = {
    ntfy: {
      async send(destination: DestinationRow, message: OutgoingMessage): Promise<TransportResult> {
        sent.push({
          destination,
          message,
          channel: notifications.ntfyChannel(),
          destinationPresent: Boolean(notifications.ownedDestination(destination.owner, destination.id)),
        });
        return { ok: true };
      },
    },
  };
  let intentId = 0;
  const security = new SecurityNotifier({
    database,
    notifications,
    users: () => store.users(),
    settings: () => store.settings(),
    transports,
    language: (id) => store.prefs(id).uiLanguage,
    now: () => NOW,
    newId: () => `intent-${++intentId}`,
  });
  const currentSession = (req: express.Request): SessionInfo | undefined => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const id = sessionUserId(token);
    const candidate = id ? findUserById(store.users(), id) : undefined;
    if (!candidate || candidate.disabled) return undefined;
    const session = readSession(candidate.secret, token);
    return session && session.userId === candidate.id && !candidate.revoked?.[session.sid] ? session : undefined;
  };
  const currentUser = (req: express.Request) => {
    const session = currentSession(req);
    return session ? findUserById(store.users(), session.userId) : undefined;
  };
  const currentDevice = (req: express.Request) => {
    const session = currentSession(req);
    if (!session) return undefined;
    const key = deviceKeyOf(session);
    return { key, record: store.deviceAccounts()[key], session };
  };
  const ctx: RouteContext = {
    store,
    security,
    needsSetup: () => !store.users().length,
    currentSession,
    currentUser,
    currentDevice,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
  };
  const app = express();
  app.set("trust proxy", true);
  app.use(express.json());
  app.use("/api", roleMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const candidate = currentUser(req);
      return candidate ? { child: Boolean(candidate.child), catalogue: Boolean(candidate.catalogue) } : undefined;
    },
  }));
  registerAuthRoutes(app, ctx);
  registerProfilesRoutes(app, ctx);
  registerNotificationRoutes(app, {
    ...ctx,
    notifications,
    transports,
    language: (id) => store.prefs(id).uiLanguage,
    collector: { collectAll: async () => [], queueTest: () => undefined },
    vapidPublicKey: async () => "test-vapid-key",
  });
  registerUsersRoutes(app, {
    ...ctx,
    deleteUserAccess: async () => undefined,
    permissionsChanged: async () => undefined,
    listOwner: () => undefined,
    listName: () => undefined,
    trackerSummary: () => [],
    trackerDisconnect: async () => undefined,
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), status });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const cookie = (id: string) => {
    const candidate = findUserById(store.users(), id)!;
    return `${SESSION_COOKIE}=${createSession(candidate.secret, id, Date.now() + 120_000, `sid-${id}-${Math.random()}`)}`;
  };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    directory,
    database,
    store,
    users,
    notifications,
    security,
    sent,
    setTransportResult() {},
    cookie,
    close: async () => undefined,
  };
}

const api = (base: string, pathname: string, options: {
  method?: string;
  body?: unknown;
  cookie?: string;
  ip?: string;
} = {}) => fetch(`${base}${pathname}`, {
  method: options.method ?? "GET",
  headers: {
    ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...(options.ip ? { "x-forwarded-for": options.ip } : {}),
  },
  body: options.body === undefined ? undefined : JSON.stringify(options.body),
});

async function startCodeSignIn(harness: RouteHarness, username: string): Promise<string> {
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username, password: PASSWORD },
    ip: `10.91.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`,
  });
  assert.equal(response.status, 401);
  return ((await response.json()) as { challenge: string }).challenge;
}

const addApp = async (harness: RouteHarness, target: UserRecord): Promise<void> => {
  const cookie = harness.cookie(target.id);
  const oldSecret = target.twoFactor!.apps[0]!.secret;
  const setup = await api(harness.base, "/api/auth/two-factor/apps/setup", {
    method: "POST",
    cookie,
    body: { currentPassword: PASSWORD, code: codeAt(oldSecret, 1) },
  });
  assert.equal(setup.status, 200);
  const pending = await setup.json() as { setupId: string; secret: string };
  const confirmed = await api(harness.base, "/api/auth/two-factor/apps", {
    method: "POST",
    cookie,
    body: { setupId: pending.setupId, code: codeAt(pending.secret, -1), name: "Second" },
  });
  assert.equal(confirmed.status, 200);
};

const removeApp = async (harness: RouteHarness, target: UserRecord): Promise<void> => {
  const response = await api(harness.base, `/api/auth/two-factor/apps/${target.twoFactor!.apps[0]!.id}`, {
    method: "DELETE",
    cookie: harness.cookie(target.id),
    body: { currentPassword: PASSWORD, recoveryCode: RECOVERY_CODE },
  });
  assert.equal(response.status, 200);
};

const changePassword = async (harness: RouteHarness, target: UserRecord): Promise<void> => {
  const response = await api(harness.base, "/api/auth/password", {
    method: "PATCH",
    cookie: harness.cookie(target.id),
    body: { currentPassword: PASSWORD, newPassword: "changed-password-271828" },
  });
  assert.equal(response.status, 200);
};

const recoveryLogin = async (harness: RouteHarness, target: UserRecord): Promise<void> => {
  const challenge = await startCodeSignIn(harness, target.username);
  const response = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    ip: `10.92.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 200)}`,
    body: { challenge, recoveryCode: RECOVERY_CODE },
  });
  assert.equal(response.status, 200);
};

const recoverySwitch = async (harness: RouteHarness, target: UserRecord): Promise<void> => {
  const cookie = harness.cookie(A);
  const token = parseCookies(cookie)[SESSION_COOKIE];
  const actor = findUserById(harness.store.users(), A)!;
  const session = readSession(actor.secret, token)!;
  const expiresAt = Date.now() + 60_000;
  await harness.store.update((state) => {
    const entry = (user: UserRecord) => ({
      secretTag: deviceSecretTag(user.secret),
      expiresAt,
      addedAt: Date.now(),
    });
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      [deviceKeyOf(session)]: {
        active: { userId: A, sid: session.sid, expiresAt: session.expiresAt, remember: true },
        description: "Security event test",
        entries: {
          [A]: entry(actor),
          [target.id]: entry(target),
        },
      },
    };
  });
  const response = await api(harness.base, "/api/profiles/switch", {
    method: "POST",
    cookie,
    body: { id: target.id, password: PASSWORD, recoveryCode: RECOVERY_CODE },
  });
  assert.equal(response.status, 200);
};

const envReset = async (harness: RouteHarness, target: UserRecord, desktop: boolean): Promise<void> => {
  await applyEnvPasswordReset({
    store: harness.store,
    env: {
      ADMIN_PASSWORD_RESET: "recovered-password-161803",
      ADMIN_USERNAME: target.username,
      ...(desktop ? {
        DESKTOP_ACCOUNT_RECOVERY: "1",
        DESKTOP_LOCAL_BACKEND: "1",
        DESKTOP_RECOVERY_KEY: "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789",
      } : {}),
    },
    log: () => undefined,
    parentPort: null,
    security: harness.security,
  });
};

interface ChangeCase {
  change: SecurityChange;
  name: string;
  users: () => UserRecord[];
  destinations?: Array<{ id: string; owner: string; topic?: string | null }>;
  requireTwoFactor?: boolean;
  run: (harness: RouteHarness, target: UserRecord | undefined) => Promise<void>;
}

const ordinary = () => account(C, "cara", "user");
const adminTarget = (over: Partial<UserRecord> = {}) => user(C, "cara", "admin", over);

const cases = (): ChangeCase[] => [
  {
    change: "adminCreated",
    name: "POST /api/users creates an administrator",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
    run: async (harness) => {
      const response = await api(harness.base, "/api/users", {
        method: "POST",
        cookie: harness.cookie(A),
        body: { username: "cara", password: "created-password-314159", role: "admin" },
      });
      assert.equal(response.status, 201);
    },
  },
  {
    change: "adminPromoted",
    name: "PATCH /api/users promotes an account",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), ordinary()],
    run: async (harness) => {
      const response = await api(harness.base, `/api/users/${C}`, {
        method: "PATCH",
        cookie: harness.cookie(A),
        body: { role: "admin" },
      });
      assert.equal(response.status, 200);
    },
  },
  {
    change: "adminDemoted",
    name: "PATCH /api/users demotes an administrator",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget()],
    run: async (harness) => {
      assert.equal((await api(harness.base, `/api/users/${C}`, {
        method: "PATCH", cookie: harness.cookie(A), body: { role: "user" },
      })).status, 200);
    },
  },
  {
    change: "adminDisabled",
    name: "PATCH /api/users disables an administrator",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget()],
    run: async (harness) => {
      assert.equal((await api(harness.base, `/api/users/${C}`, {
        method: "PATCH", cookie: harness.cookie(A), body: { disabled: true },
      })).status, 200);
    },
  },
  {
    change: "adminEnabled",
    name: "PATCH /api/users enables an administrator",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget({ disabled: true })],
    run: async (harness) => {
      assert.equal((await api(harness.base, `/api/users/${C}`, {
        method: "PATCH", cookie: harness.cookie(A), body: { disabled: false },
      })).status, 200);
    },
  },
  {
    change: "adminDeleted",
    name: "DELETE /api/users removes an administrator",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget()],
    run: async (harness) => {
      assert.equal((await api(harness.base, `/api/users/${C}`, {
        method: "DELETE", cookie: harness.cookie(A), body: {},
      })).status, 204);
    },
  },
  {
    change: "passwordReset",
    name: "PATCH /api/users/:id/password resets an administrator password",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget()],
    run: async (harness) => {
      assert.equal((await api(harness.base, `/api/users/${C}/password`, {
        method: "PATCH", cookie: harness.cookie(A), body: { password: "reset-password-161803" },
      })).status, 200);
    },
  },
  {
    change: "twoFactorRequirementOff",
    name: "PUT /api/users/two-factor-requirement turns the requirement off",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
    requireTwoFactor: true,
    run: async (harness) => {
      assert.equal((await api(harness.base, "/api/users/two-factor-requirement", {
        method: "PUT", cookie: harness.cookie(A), body: { required: false },
      })).status, 200);
    },
  },
  {
    change: "twoFactorAdminOff",
    name: "DELETE /api/users/:id/two-factor turns off an administrator factor",
    users: () => [
      account(A, "ada", "admin"),
      account(B, "bea", "admin"),
      adminTarget({ twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]) }),
    ],
    run: async (harness) => {
      assert.equal((await api(harness.base, `/api/users/${C}/two-factor`, {
        method: "DELETE", cookie: harness.cookie(A), body: {},
      })).status, 200);
    },
  },
  {
    change: "twoFactorSelfOff",
    name: "DELETE /api/auth/two-factor turns off an administrator factor",
    users: () => [
      account(A, "ada", "admin"),
      account(B, "bea", "admin"),
      adminTarget({ twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]) }),
    ],
    run: async (harness, target) => {
      assert.equal((await api(harness.base, "/api/auth/two-factor", {
        method: "DELETE",
        cookie: harness.cookie(target!.id),
        body: { currentPassword: PASSWORD, recoveryCode: RECOVERY_CODE },
      })).status, 204);
    },
  },
  {
    change: "appAdded",
    name: "POST /api/auth/two-factor/apps confirms an administrator app",
    users: () => [
      account(A, "ada", "admin"),
      account(B, "bea", "admin"),
      adminTarget({ twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]) }),
    ],
    run: async (harness, target) => addApp(harness, target!),
  },
  {
    change: "appRemoved",
    name: "DELETE /api/auth/two-factor/apps removes an administrator app",
    users: () => [
      account(A, "ada", "admin"),
      account(B, "bea", "admin"),
      adminTarget({ twoFactor: twoFactor([
        { id: "tfa_00000001", secret: newTotpSecret() },
        { id: "tfa_00000002", secret: newTotpSecret() },
      ]) }),
    ],
    run: async (harness, target) => removeApp(harness, target!),
  },
  {
    change: "recoveryCodes",
    name: "POST /api/auth/two-factor/recovery-codes issues administrator codes",
    users: () => [
      account(A, "ada", "admin"),
      account(B, "bea", "admin"),
      adminTarget({ twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]) }),
    ],
    run: async (harness, target) => {
      const response = await api(harness.base, "/api/auth/two-factor/recovery-codes", {
        method: "POST",
        cookie: harness.cookie(target!.id),
        body: { code: currentCode(target!.twoFactor!.apps[0]!.secret) },
      });
      assert.equal(response.status, 200);
    },
  },
  {
    change: "passwordChanged",
    name: "PATCH /api/auth/password changes an administrator password",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget()],
    run: async (harness, target) => changePassword(harness, target!),
  },
  {
    change: "recoverySignIn",
    name: "POST /api/auth/login/code signs in an administrator with a recovery code",
    users: () => [
      account(A, "ada", "admin"),
      account(B, "bea", "admin"),
      adminTarget({ twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]) }),
    ],
    run: async (harness, target) => recoveryLogin(harness, target!),
  },
  {
    change: "recoverySignIn",
    name: "POST /api/profiles/switch enters an administrator with a recovery code",
    users: () => [
      account(A, "ada", "admin"),
      account(B, "bea", "admin"),
      adminTarget({ twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]) }),
    ],
    run: async (harness, target) => recoverySwitch(harness, target!),
  },
  {
    change: "destinationRemoved",
    name: "DELETE /api/notifications/destinations removes an administrator destination",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
    destinations: [
      { id: "dest-a", owner: A, topic: "aaaaaaaaaaaaaaaaaaaaaaaaaa" },
      { id: "dest-a2", owner: A, topic: "cccccccccccccccccccccccccc" },
      { id: "dest-b", owner: B, topic: "bbbbbbbbbbbbbbbbbbbbbbbbbb" },
    ],
    run: async (harness) => {
      assert.equal((await api(harness.base, "/api/notifications/destinations/dest-a2", {
        method: "DELETE", cookie: harness.cookie(A), body: {},
      })).status, 200);
      assert.equal(harness.sent[0]!.destination.topic, "cccccccccccccccccccccccccc");
      assert.equal(harness.sent[0]!.destinationPresent, true);
    },
  },
  {
    change: "topicRegenerated",
    name: "POST /api/notifications/ntfy replaces an administrator topic",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
    run: async (harness) => {
      const oldTopic = harness.notifications.destinationsFor(A)[0]!.topic;
      assert.equal((await api(harness.base, "/api/notifications/ntfy", {
        method: "POST", cookie: harness.cookie(A), body: {},
      })).status, 200);
      assert.equal(harness.sent[0]!.destination.topic, oldTopic);
      assert.equal(harness.sent[0]!.destinationPresent, true);
    },
  },
  {
    change: "channelChanged",
    name: "PATCH /api/notifications/admin switches ntfy off",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
    run: async (harness) => {
      assert.equal((await api(harness.base, "/api/notifications/admin", {
        method: "PATCH", cookie: harness.cookie(A), body: { ntfy: { enabled: false } },
      })).status, 200);
      assert.deepEqual(harness.sent.map((entry) => entry.destination.owner).sort(), [A, B]);
      assert.ok(harness.sent.every((entry) => entry.channel?.enabled === true));
    },
  },
  {
    change: "appAdded",
    name: "POST /api/auth/two-factor/enable turns two-factor sign-in on for an administrator",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget()],
    run: async (harness) => {
      const cookie = harness.cookie(C);
      const setup = await api(harness.base, "/api/auth/two-factor/setup", {
        method: "POST", cookie, body: { currentPassword: PASSWORD },
      });
      assert.equal(setup.status, 200);
      const { secret } = await setup.json() as { secret: string };
      assert.equal((await api(harness.base, "/api/auth/two-factor/enable", {
        method: "POST", cookie, body: { code: currentCode(secret), name: "Phone" },
      })).status, 200);
    },
  },
  {
    change: "channelChanged",
    name: "PATCH /api/notifications/admin replaces the ntfy token",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
    run: async (harness) => {
      assert.equal((await api(harness.base, "/api/notifications/admin", {
        method: "PATCH", cookie: harness.cookie(A),
        body: { ntfy: { token: "tk_wrong", expectedOrigin: "https://ntfy.example" } },
      })).status, 200);
      assert.deepEqual(harness.sent.map((entry) => entry.destination.owner).sort(), [A, B]);
      assert.ok(harness.sent.every((entry) => entry.channel?.token === ""), "sent before the new token was saved");
    },
  },
  {
    change: "channelChanged",
    name: "PATCH /api/notifications/admin moves ntfy to another path on the same server",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
    run: async (harness) => {
      assert.equal((await api(harness.base, "/api/notifications/admin", {
        method: "PATCH", cookie: harness.cookie(A), body: { ntfy: { server: "https://ntfy.example/elsewhere" } },
      })).status, 200);
      assert.ok(harness.sent.every((entry) => entry.channel?.server === "https://ntfy.example"));
    },
  },
  {
    change: "channelChanged",
    name: "PATCH /api/notifications/admin switches the home-network setting",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
    run: async (harness) => {
      assert.equal((await api(harness.base, "/api/notifications/admin", {
        method: "PATCH", cookie: harness.cookie(A), body: { ntfy: { allowLan: true } },
      })).status, 200);
      assert.equal(harness.sent.length, 2);
    },
  },
  {
    change: "envReset",
    name: "ADMIN_PASSWORD_RESET resets an administrator",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget()],
    run: async (harness, target) => envReset(harness, target!, false),
  },
  {
    change: "desktopRecovery",
    name: "desktop recovery resets an administrator",
    users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), adminTarget({
      desktopRecoveryKey: {
        digest: desktopRecoveryDigest("ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789"),
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    })],
    run: async (harness, target) => envReset(harness, target!, true),
  },
];

test("every security change raises exactly one event per eligible administrator", async (t) => {
  for (const entry of cases()) {
    await t.test(entry.name, async (subtest) => {
      const harness = await routeFixture(subtest, {
        users: entry.users(),
        destinations: entry.destinations,
        requireTwoFactor: entry.requireTwoFactor,
      });
      const target = findUserById(harness.store.users(), C);
      await entry.run(harness, target);
      const rows = await eventRows(harness.database);
      const label = `${entry.change}: ${entry.name}`;
      assert.deepEqual(rows.map((row) => row.owner), [A, B], label);
      assert.equal(rows[0]!.kind, requireKind(entry.change), label);
      assert.equal(rows[1]!.kind, requireKind(entry.change), label);
      for (const row of rows) {
        const subject = JSON.parse(row.subject) as { change: string; eventId: string };
        assert.deepEqual(Object.keys(subject).sort(), ["change", "eventId"], label);
        assert.equal(subject.change, entry.change, label);
        assert.equal(row.dedupe_key, `security:${subject.eventId}`, label);
      }
      assert.deepEqual(await intentRows(harness.database), [], label);
    });
  }
});

test("an administrator who is demoted, disabled or deleted is told directly", async (t) => {
  const runs: Array<{ name: string; change: SecurityChange; request: { method: string; path: string; body: Record<string, unknown>; status: number } }> = [
    { name: "demoted", change: "adminDemoted", request: { method: "PATCH", path: `/api/users/${C}`, body: { role: "user" }, status: 200 } },
    { name: "disabled", change: "adminDisabled", request: { method: "PATCH", path: `/api/users/${C}`, body: { disabled: true }, status: 200 } },
    { name: "deleted", change: "adminDeleted", request: { method: "DELETE", path: `/api/users/${C}`, body: {}, status: 204 } },
  ];
  for (const run of runs) {
    await t.test(run.name, async (subtest) => {
      const harness = await routeFixture(subtest, {
        users: [account(A, "ada", "admin"), adminTarget()],
        destinations: [
          { id: "dest-a", owner: A, topic: "aaaaaaaaaaaaaaaaaaaaaaaaaa" },
          { id: "dest-c", owner: C, topic: "cccccccccccccccccccccccccc" },
        ],
      });
      assert.equal((await api(harness.base, run.request.path, {
        method: run.request.method, cookie: harness.cookie(A), body: run.request.body,
      })).status, run.request.status);
      const toTarget = harness.sent.filter((entry) => entry.destination.owner === C);
      assert.equal(toTarget.length, 1, `${run.name}: one direct message to the affected administrator`);
      assert.equal(toTarget[0]!.destination.topic, "cccccccccccccccccccccccccc");
      assert.equal(toTarget[0]!.message.kind, "security.admins");
      assert.deepEqual((await eventRows(harness.database)).map((row) => row.owner), [A], `${run.name}: the remaining administrator gets the event`);
    });
  }
});

test("a refused demotion sends no farewell", async (t) => {
  const harness = await routeFixture(t, {
    users: [account(A, "ada", "admin")],
    destinations: [{ id: "dest-a", owner: A, topic: "aaaaaaaaaaaaaaaaaaaaaaaaaa" }],
  });
  const response = await api(harness.base, `/api/users/${A}`, {
    method: "PATCH", cookie: harness.cookie(A), body: { role: "user" },
  });
  assert.notEqual(response.status, 200);
  assert.deepEqual(harness.sent, []);
  assert.deepEqual(await eventRows(harness.database), []);
});

const requireKind = (change: SecurityChange) => {
  if (["adminCreated", "adminPromoted", "adminDemoted", "adminDisabled", "adminEnabled", "adminDeleted"].includes(change)) {
    return "security.admins";
  }
  if (["twoFactorSelfOff", "twoFactorAdminOff", "twoFactorRequirementOff"].includes(change)) {
    return "security.twoFactorWeakened";
  }
  if (change === "envReset" || change === "desktopRecovery") return "security.passwordEnvReset";
  return "security.adminSignIn";
};

test("ordinary account changes stay silent and leave no intent", async (t) => {
  const silentCases: Array<Omit<ChangeCase, "change" | "name"> & { name: string }> = [
    {
      name: "ordinary creation",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin")],
      run: async (harness) => {
        assert.equal((await api(harness.base, "/api/users", {
          method: "POST", cookie: harness.cookie(A), body: { username: "cara", password: "created-password-314159" },
        })).status, 201);
      },
    },
    {
      name: "ordinary disable",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), ordinary()],
      run: async (harness) => {
        assert.equal((await api(harness.base, `/api/users/${C}`, {
          method: "PATCH", cookie: harness.cookie(A), body: { disabled: true },
        })).status, 200);
      },
    },
    {
      name: "ordinary enable",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", { disabled: true })],
      run: async (harness) => {
        assert.equal((await api(harness.base, `/api/users/${C}`, {
          method: "PATCH", cookie: harness.cookie(A), body: { disabled: false },
        })).status, 200);
      },
    },
    {
      name: "ordinary delete",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), ordinary()],
      run: async (harness) => {
        assert.equal((await api(harness.base, `/api/users/${C}`, {
          method: "DELETE", cookie: harness.cookie(A), body: {},
        })).status, 204);
      },
    },
    {
      name: "ordinary password reset",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), ordinary()],
      run: async (harness) => {
        assert.equal((await api(harness.base, `/api/users/${C}/password`, {
          method: "PATCH", cookie: harness.cookie(A), body: { password: "reset-password-161803" },
        })).status, 200);
      },
    },
    {
      name: "ordinary password change",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), ordinary()],
      run: async (harness, target) => changePassword(harness, target!),
    },
    {
      name: "ordinary administrator two-factor removal",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", {
        twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]),
      })],
      run: async (harness) => {
        assert.equal((await api(harness.base, `/api/users/${C}/two-factor`, {
          method: "DELETE", cookie: harness.cookie(A), body: {},
        })).status, 200);
      },
    },
    {
      name: "ordinary self-service two-factor removal",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", {
        twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]),
      })],
      run: async (harness, target) => {
        assert.equal((await api(harness.base, "/api/auth/two-factor", {
          method: "DELETE",
          cookie: harness.cookie(target!.id),
          body: { currentPassword: PASSWORD, recoveryCode: RECOVERY_CODE },
        })).status, 204);
      },
    },
    {
      name: "ordinary app add",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", {
        twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]),
      })],
      run: async (harness, target) => addApp(harness, target!),
    },
    {
      name: "ordinary app removal",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", {
        twoFactor: twoFactor([
          { id: "tfa_00000001", secret: newTotpSecret() },
          { id: "tfa_00000002", secret: newTotpSecret() },
        ]),
      })],
      run: async (harness, target) => removeApp(harness, target!),
    },
    {
      name: "ordinary recovery-code regeneration",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", {
        twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]),
      })],
      run: async (harness, target) => {
        assert.equal((await api(harness.base, "/api/auth/two-factor/recovery-codes", {
          method: "POST",
          cookie: harness.cookie(target!.id),
          body: { code: currentCode(target!.twoFactor!.apps[0]!.secret) },
        })).status, 200);
      },
    },
    {
      name: "ordinary recovery sign-in",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", {
        twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]),
      })],
      run: async (harness, target) => recoveryLogin(harness, target!),
    },
    {
      name: "ordinary profile recovery sign-in",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", {
        twoFactor: twoFactor([{ id: "tfa_00000001", secret: newTotpSecret() }]),
      })],
      run: async (harness, target) => recoverySwitch(harness, target!),
    },
    {
      name: "ordinary environment reset",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), ordinary()],
      run: async (harness, target) => envReset(harness, target!, false),
    },
    {
      name: "ordinary desktop recovery",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), user(C, "cara", "user", {
        desktopRecoveryKey: {
          digest: desktopRecoveryDigest("ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789"),
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      })],
      run: async (harness, target) => envReset(harness, target!, true),
    },
    {
      name: "ordinary destination removal",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), ordinary()],
      destinations: [
        { id: "dest-a", owner: A, topic: "aaaaaaaaaaaaaaaaaaaaaaaaaa" },
        { id: "dest-b", owner: B, topic: "bbbbbbbbbbbbbbbbbbbbbbbbbb" },
        { id: "dest-c", owner: C, topic: "cccccccccccccccccccccccccc" },
      ],
      run: async (harness) => {
        assert.equal((await api(harness.base, "/api/notifications/destinations/dest-c", {
          method: "DELETE", cookie: harness.cookie(C), body: {},
        })).status, 200);
      },
    },
    {
      name: "ordinary topic regeneration",
      users: () => [account(A, "ada", "admin"), account(B, "bea", "admin"), ordinary()],
      destinations: [
        { id: "dest-a", owner: A, topic: "aaaaaaaaaaaaaaaaaaaaaaaaaa" },
        { id: "dest-b", owner: B, topic: "bbbbbbbbbbbbbbbbbbbbbbbbbb" },
        { id: "dest-c", owner: C, topic: "cccccccccccccccccccccccccc" },
      ],
      run: async (harness) => {
        assert.equal((await api(harness.base, "/api/notifications/ntfy", {
          method: "POST", cookie: harness.cookie(C), body: {},
        })).status, 200);
      },
    },
  ];
  for (const entry of silentCases) {
    await t.test(entry.name, async (subtest) => {
      const harness = await routeFixture(subtest, { users: entry.users(), destinations: entry.destinations });
      await entry.run(harness, findUserById(harness.store.users(), C));
      assert.deepEqual(await eventRows(harness.database), [], entry.name);
      assert.deepEqual(await intentRows(harness.database), [], entry.name);
    });
  }
});

test("queued security deliveries bypass quiet hours and are due now", async (t) => {
  const fixture = await coreFixture(t, {
    now: NOW,
    users: [user(A, "ada", "admin"), user(B, "bea", "admin")],
  });
  const prefs = fixture.notifications.prefsFor(A);
  prefs.quiet = { from: "22:00", to: "07:00" };
  await fixture.notifications.savePrefs(A, prefs);
  await fixture.security.raise({ change: "passwordChanged", accountId: A });
  assert.deepEqual(
    await fixture.database.all<{ due_at: string }>("SELECT due_at FROM notification_deliveries WHERE kind = 'security.adminSignIn' ORDER BY destination"),
    [
      { due_at: new Date(NOW).toISOString() },
      { due_at: new Date(NOW).toISOString() },
    ],
  );
});

test("security preferences normalize to on after an administrator stores false", async (t) => {
  const fixture = await coreFixture(t, { users: [user(A, "ada", "admin")] });
  const prefs = defaultPrefs(true);
  for (const kind of [
    "security.admins",
    "security.twoFactorWeakened",
    "security.adminSignIn",
    "security.passwordEnvReset",
  ] as const) prefs.events[kind] = false;
  const saved = await fixture.notifications.savePrefs(A, prefs);
  for (const kind of [
    "security.admins",
    "security.twoFactorWeakened",
    "security.adminSignIn",
    "security.passwordEnvReset",
  ] as const) assert.equal(saved.events[kind], true, kind);
});

test("saving the ntfy settings unchanged, or setting up a channel that was off, raises nothing", async (t) => {
  const harness = await routeFixture(t, {
    users: [account(A, "ada", "admin"), account(B, "bea", "admin")],
  });
  const response = await api(harness.base, "/api/notifications/admin", {
    method: "PATCH",
    cookie: harness.cookie(A),
    body: { ntfy: { server: "https://ntfy.example", enabled: true } },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(harness.sent, []);
  assert.deepEqual(await eventRows(harness.database), []);
  assert.deepEqual(await intentRows(harness.database), []);
});

test("a channel that was not delivering has nothing to silence", async (t) => {
  const harness = await routeFixture(t, {
    users: [account(A, "ada", "admin"), account(B, "bea", "admin")],
    ntfy: { enabled: false, server: "https://ntfy.example" },
  });
  const response = await api(harness.base, "/api/notifications/admin", {
    method: "PATCH",
    cookie: harness.cookie(A),
    body: { ntfy: { server: "https://ntfy.other", enabled: true } },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await eventRows(harness.database), []);
  assert.deepEqual(await intentRows(harness.database), []);
});

test("changing the ntfy origin sends a farewell on the old channel and raises the change", async (t) => {
  const harness = await routeFixture(t, {
    users: [account(A, "ada", "admin"), account(B, "bea", "admin")],
  });
  const response = await api(harness.base, "/api/notifications/admin", {
    method: "PATCH",
    cookie: harness.cookie(A),
    body: { ntfy: { server: "https://other.example" } },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(harness.sent.map((entry) => entry.destination.owner).sort(), [A, B]);
  assert.ok(harness.sent.every((entry) => entry.channel?.server === "https://ntfy.example"));
  assert.deepEqual((await eventRows(harness.database)).map((row) => row.owner), [A, B]);
});

test("channel, topic and destination changes are written in one batch with their alert", async (t) => {
  const runs: Array<{ name: string; table: string; call: (harness: RouteHarness) => Promise<Response> }> = [
    {
      name: "channel",
      table: "notification_channels",
      call: (harness) => api(harness.base, "/api/notifications/admin", {
        method: "PATCH",
        cookie: harness.cookie(A),
        body: { ntfy: { server: "https://other.example" } },
      }),
    },
    {
      name: "topic",
      table: "UPDATE notification_destinations SET topic",
      call: (harness) => api(harness.base, "/api/notifications/ntfy", {
        method: "POST",
        cookie: harness.cookie(A),
        body: {},
      }),
    },
    {
      name: "destination",
      table: "DELETE FROM notification_destinations",
      call: (harness) => api(harness.base, "/api/notifications/destinations/dest-a", {
        method: "DELETE",
        cookie: harness.cookie(A),
        body: {},
      }),
    },
  ];
  for (const run of runs) {
    const harness = await routeFixture(t, {
      users: [account(A, "ada", "admin"), account(B, "bea", "admin")],
    });
    const batches: string[][] = [];
    const originalBatch = harness.database.batch.bind(harness.database);
    harness.database.batch = async (statements) => {
      batches.push(statements.map((statement) => statement.sql));
      return originalBatch(statements);
    };
    assert.equal((await run.call(harness)).status, 200, run.name);
    const changing = batches.filter((sqls) => sqls.some((sql) => sql.includes(run.table)));
    assert.equal(changing.length, 1, run.name);
    assert.ok(changing[0]!.some((sql) => sql.startsWith("INSERT INTO notification_events")), `${run.name}: alert in the same batch`);
    assert.deepEqual((await eventRows(harness.database)).map((row) => row.owner),
      run.name === "destination" ? [B] : [A, B], run.name);

    // A write that fails keeps neither the change nor the alert.
    const again = await routeFixture(t, {
      users: [account(A, "ada", "admin"), account(B, "bea", "admin")],
    });
    const failing = again.database.batch.bind(again.database);
    again.database.batch = async (statements) => {
      if (statements.some((statement) => statement.sql.includes(run.table))) throw new Error("disk full");
      return failing(statements);
    };
    assert.notEqual((await run.call(again)).status, 200, run.name);
    assert.deepEqual(await eventRows(again.database), [], `${run.name}: no alert without the change`);
  }
});

test("creating the first administrator ntfy destination raises no change", async (t) => {
  const harness = await routeFixture(t, {
    users: [account(A, "ada", "admin"), account(B, "bea", "admin")],
    destinations: [{ id: "dest-b", owner: B, topic: "bbbbbbbbbbbbbbbbbbbbbbbbbb" }],
  });
  assert.equal((await api(harness.base, "/api/notifications/ntfy", {
    method: "POST",
    cookie: harness.cookie(A),
    body: {},
  })).status, 200);
  assert.equal(harness.sent.length, 0);
  assert.deepEqual(await eventRows(harness.database), []);
});

