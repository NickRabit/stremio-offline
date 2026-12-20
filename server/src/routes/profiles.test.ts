import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { configureClientAddresses } from "../client-address.js";
import {
  createSession, DEVICE_COOKIE, hashPassword, parseCookies, readSession, SESSION_COOKIE,
  sessionLifetimeMs, sessionUserId, type SessionInfo,
} from "../auth.js";
import {
  deviceCookieValue, EXPIRED_LISTING_MS, hashDeviceSecret, matchCredential, parseDeviceCookie,
  type ActiveSlot, type DeviceAccounts, type DeviceEntry, type DeviceRecord,
} from "../device-accounts.js";
import { deviceKeyOf, secretTag, type DeviceRegistry } from "../devices.js";
import { messageKeyOf } from "../errors.js";
import { flushLog, initLogger } from "../logger.js";
import { profileAttempts } from "../profile-attempts.js";
import {
  isDeviceAllowed, OPEN_PATHS, roleMiddleware,
} from "../roles.js";
import { defaultInstanceSettings, Store, type State } from "../store.js";
import { totpAt, totpCounter } from "../totp.js";
import { emptyUserData, findUserById, newUserPermissions, type UserRecord } from "../users.js";
import { privateAuthResponses, registerAuthRoutes } from "./auth.js";
import type { DevicePrincipal, RouteContext } from "./context.js";
import { registerProfilesRoutes } from "./profiles.js";
import { registerUsersRoutes } from "./users.js";

const ALICE = "usr_00000001";
const BOB = "usr_00000002";
const CAROL = "usr_00000003";
const DAVE = "usr_00000004";
const ERIN = "usr_00000005";
const FACTOR_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

const factorRecord = (secret: string, lastStep: number, recovery: string[] = []): NonNullable<UserRecord["twoFactor"]> => ({
  enabledAt: "2026-01-01T00:00:00.000Z",
  apps: [{
    id: "tfa_00000001",
    name: "",
    secret,
    addedAt: "2026-01-01T00:00:00.000Z",
    lastStep,
  }],
  recovery,
});

type AccountOptions = Partial<UserRecord> & Pick<UserRecord, "id" | "username"> & { password?: string };

const account = async (over: AccountOptions): Promise<UserRecord> => {
  const { password, ...fields } = over;
  return {
    passwordHash: await hashPassword(password || "current-secret"),
    secret: `secret-${over.id}`,
    role: "user",
    createdAt: "2026-01-01T00:00:00.000Z",
    permissions: newUserPermissions(),
    permissionsVersion: 0,
    ...fields,
  };
};

const deviceEntry = (user: UserRecord, over: Partial<DeviceEntry> = {}): DeviceEntry => ({
  secretTag: secretTag(user.secret),
  expiresAt: Date.now() + 120_000,
  addedAt: Date.now(),
  ...over,
});

const deviceRecord = (entries: Record<string, DeviceEntry>, over: Partial<DeviceRecord> = {}): DeviceRecord => ({
  description: "Test device",
  entries,
  ...over,
});

const slot = (
  user: UserRecord,
  sid: string,
  over: Partial<ActiveSlot> = {},
): ActiveSlot => ({
  userId: user.id,
  sid,
  expiresAt: Date.now() + 120_000,
  remember: true,
  ...over,
});

const sessionCookie = (
  user: UserRecord,
  sid: string,
  device: string,
  expiresAt = Date.now() + 120_000,
) => createSession(user.secret, user.id, expiresAt, sid, true, undefined, device);

interface Harness {
  base: string;
  dir: string;
  store: Store;
  stopped: string[];
  forgotten: string[];
  deviceForgets: string[];
  registry: Map<string, { sid: string; expiresAt: number }>;
  writes: number;
  beforeNextUpdate(run: () => Promise<void>): void;
  close(): Promise<void>;
}

const mount = async (users: UserRecord[], deviceAccounts: DeviceAccounts = {}): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-profiles-"));
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: [],
    settings: defaultInstanceSettings(),
    defaultsInstalled: true,
    users,
    userData: Object.fromEntries(users.map((user) => [user.id, {
      ...emptyUserData(),
      prefs: { uiLanguage: user.id === BOB ? "cs" : "en" },
    }])),
    deviceAccounts,
    libraries: [],
    mediaConnections: [],
    remoteLibraries: [],
  }));
  const store = new Store(dir, dir);
  await store.load();

  const stopped: string[] = [];
  const forgotten: string[] = [];
  const deviceForgets: string[] = [];
  const registry = new Map<string, { sid: string; expiresAt: number }>();
  let writes = 0;
  let beforeUpdate: (() => Promise<void>) | undefined;
  const update = store.update.bind(store);
  (store as unknown as { update(mutate: (state: State) => unknown): Promise<void> }).update = async (mutate) => {
    writes += 1;
    const hook = beforeUpdate;
    beforeUpdate = undefined;
    if (hook) await hook();
    return update(mutate);
  };

  const currentSession = (req: express.Request): SessionInfo | undefined => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const id = sessionUserId(token);
    const user = id ? findUserById(store.users(), id) : undefined;
    if (!user || user.disabled) return undefined;
    const info = readSession(user.secret, token);
    if (!info || info.userId !== user.id || user.revoked?.[info.sid]) return undefined;
    return info;
  };
  const currentUser = (req: express.Request): UserRecord | undefined => {
    const session = currentSession(req);
    return session ? findUserById(store.users(), session.userId) : undefined;
  };
  const principals = new WeakMap<express.Request, DevicePrincipal | null>();
  const currentDevice = (req: express.Request): DevicePrincipal | undefined => {
    const cached = principals.get(req);
    if (cached !== undefined) return cached ?? undefined;
    const cookie = parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE]);
    const session = currentSession(req);
    const key = session ? deviceKeyOf(session) : cookie?.key;
    if (!key) {
      principals.set(req, null);
      return undefined;
    }
    const record = store.deviceAccounts()[key];
    if (!record) {
      const principal: DevicePrincipal | undefined = session ? { key, record: undefined, session } : undefined;
      principals.set(req, principal ?? null);
      return principal;
    }
    const credential = cookie?.key === key ? matchCredential(record, cookie.secret, Date.now()) : undefined;
    if (!session && !credential) {
      principals.set(req, null);
      return undefined;
    }
    const principal: DevicePrincipal = {
      key,
      record,
      ...(session ? { session } : {}),
      ...(credential ? { credential } : {}),
    };
    principals.set(req, principal);
    return principal;
  };

  const devices = {
    expiryOf: (key: string, sid: string) => {
      const row = registry.get(key);
      return row?.sid === sid ? row.expiresAt : undefined;
    },
    adopt: (key: string, next: { sid: string; expiresAt: number }) => {
      if (registry.has(key)) registry.set(key, { sid: next.sid, expiresAt: next.expiresAt });
    },
    forget: (key: string) => {
      deviceForgets.push(key);
      registry.delete(key);
    },
    counts: () => new Map<string, number>(),
    lastUse: () => new Map<string, number>(),
  } as unknown as DeviceRegistry;

  const ctx: RouteContext = {
    store,
    needsSetup: () => !store.users().length,
    currentSession,
    currentUser,
    currentDevice,
    isSecure: () => false,
    stopOwnedPlayback: async (sid) => { stopped.push(sid); },
    stopUserSessions: async () => undefined,
    forgetMediaPlayback: (userId) => { forgotten.push(userId); },
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    devices,
  };

  const app = express();
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  app.use(express.json());
  app.use("/api", (req, res, next) => {
    if (OPEN_PATHS.has(req.path)) return next();
    if (currentUser(req)) return next();
    if (isDeviceAllowed(req.method, req.path) && currentDevice(req)) return next();
    res.status(401).json({ error: "Not signed in.", messageKey: "err.notSignedIn" });
  });
  app.use("/api", async (req, _res, next) => {
    const principal = currentDevice(req);
    if (principal?.credential !== "pending") return next();
    const cookie = parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE]);
    if (!cookie) return next();
    try {
      const hash = hashDeviceSecret(cookie.secret);
      const now = Date.now();
      await store.update((state) => {
        const record = state.deviceAccounts?.[principal.key];
        if (!record) return false;
        if (record.credential && record.credential === hash) return false;
        if (!record.pending?.some((entry) => entry.until > now && entry.hash === hash)) return false;
        record.credential = hash;
        delete record.pending;
      });
      principals.delete(req);
      next();
    } catch (error) {
      next(error);
    }
  });
  app.use("/api", roleMiddleware({
    isOpen: (req) => OPEN_PATHS.has(req.path),
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const user = currentUser(req);
      return user ? { child: Boolean(user.child), catalogue: Boolean(user.catalogue) } : undefined;
    },
  }));
  app.use("/api/auth", privateAuthResponses);
  registerAuthRoutes(app, ctx);
  registerProfilesRoutes(app, ctx);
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
    const vars = (error as { vars?: unknown }).vars;
    res.status(status).json({
      error: error instanceof Error ? error.message : String(error),
      messageKey: messageKeyOf(error),
      ...(vars ? { vars } : {}),
    });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    dir,
    store,
    stopped,
    forgotten,
    deviceForgets,
    registry,
    get writes() { return writes; },
    beforeNextUpdate: (run) => { beforeUpdate = run; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
};

interface ApiInit {
  method?: string;
  body?: unknown;
  session?: string;
  device?: string;
  ip?: string;
  secFetchSite?: string;
}

const api = (base: string, pathname: string, init: ApiInit = {}) => {
  const cookies = [
    ...(init.session ? [`${SESSION_COOKIE}=${init.session}`] : []),
    ...(init.device ? [`${DEVICE_COOKIE}=${init.device}`] : []),
  ];
  return fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookies.length ? { cookie: cookies.join("; ") } : {}),
      ...(init.ip ? { "x-forwarded-for": init.ip } : {}),
      ...(init.secFetchSite ? { "sec-fetch-site": init.secFetchSite } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
};

const keyOf = async (response: Response) =>
  ((await response.json()) as { messageKey?: string }).messageKey;

const responseCookie = (response: Response, name: string): string | undefined => {
  for (const value of response.headers.getSetCookie()) {
    if (value.startsWith(`${name}=`)) return value.slice(name.length + 1).split(";")[0];
  }
  return undefined;
};

test("a device lists only its remembered entries and cannot enter another device's account", async (t) => {
  const alice = await account({ id: ALICE, username: "alice", unlock: "pin", pinHash: await hashPassword("1234") });
  const bob = await account({ id: BOB, username: "bob", unlock: "none" });
  const carol = await account({ id: CAROL, username: "carol", unlock: "none" });
  const harness = await mount([alice, bob, carol], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-a") },
    ),
    "dev-b": deviceRecord({ [CAROL]: deviceEntry(carol) }, { active: slot(carol, "sid-b") }),
  });
  t.after(harness.close);
  const session = sessionCookie(alice, "sid-a", "dev-a");

  const listed = await api(harness.base, "/api/profiles", { session });
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await listed.json(), {
    profiles: [
      { id: ALICE, username: "alice", unlock: "pin", current: true, pinLocked: false },
      { id: BOB, username: "bob", unlock: "none", current: false },
    ],
    canAdd: true,
    canSignOut: true,
    canRemove: true,
  });

  const switched = await api(harness.base, "/api/profiles/switch", { method: "POST", session, body: { id: CAROL } });
  assert.equal(switched.status, 404);
  assert.equal(await keyOf(switched), "err.profileUnavailable");
  const forgotten = await api(harness.base, "/api/profiles/forget", { method: "POST", session, body: { id: CAROL } });
  assert.equal(forgotten.status, 404);
});

test("an account opened with nothing is unavailable when the device never remembered it", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob", unlock: "none" });
  const harness = await mount([alice, bob], {
    "dev-a": deviceRecord({ [ALICE]: deviceEntry(alice) }, { active: slot(alice, "sid-a") }),
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/profiles/switch", {
    method: "POST",
    session: sessionCookie(alice, "sid-a", "dev-a"),
    body: { id: BOB },
  });
  assert.equal(response.status, 404);
  assert.equal(harness.writes, 0);
});

test("switch by none, PIN and password issues a fresh session", async (t) => {
  for (const kind of ["none", "pin", "password"] as const) {
    const alice = await account({ id: ALICE, username: "alice" });
    const bob = await account({
      id: BOB,
      username: "bob",
      unlock: kind,
      ...(kind === "pin" ? { pinHash: await hashPassword("1234") } : {}),
    });
    const harness = await mount([alice, bob], {
      "dev-a": deviceRecord(
        { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob, { expiresAt: Date.now() + 50_000 }) },
        { active: slot(alice, `sid-${kind}`) },
      ),
    });
    profileAttempts.succeed(BOB);
    try {
      const session = sessionCookie(alice, `sid-${kind}`, "dev-a");
      if (kind === "pin") {
        const wrong = await api(harness.base, "/api/profiles/switch", {
          method: "POST", session, body: { id: BOB, pin: "9999" },
        });
        assert.equal(wrong.status, 401);
      }
      if (kind === "password") {
        const wrong = await api(harness.base, "/api/profiles/switch", {
          method: "POST", session, body: { id: BOB, password: "wrong" },
        });
        assert.equal(wrong.status, 401);
      }
      const response = await api(harness.base, "/api/profiles/switch", {
        method: "POST",
        session,
        body: kind === "pin" ? { id: BOB, pin: "1234" } : kind === "password" ? { id: BOB, password: "current-secret" } : { id: BOB },
      });
      assert.equal(response.status, 200, kind);
      assert.equal((await response.json() as { username: string }).username, "bob");
      assert.equal(harness.forgotten[0], ALICE);
      const issued = responseCookie(response, SESSION_COOKIE);
      assert.ok(issued);
      const parsed = readSession(bob.secret, issued);
      assert.equal(parsed?.userId, BOB);
      assert.equal(parsed?.device, "dev-a");
      if (kind === "password") {
        assert.ok(parsed && parsed.expiresAt > Date.now() + sessionLifetimeMs(bob) - 5_000);
      } else {
        assert.ok(parsed && parsed.expiresAt < Date.now() + 55_000);
      }
    } finally {
      profileAttempts.succeed(BOB);
      await harness.close();
    }
  }
});

test("the sixth failure waits, counting is per target, and the tenth locks the PIN", async (t) => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const alice = await account({ id: ALICE, username: "alice" });
  const carol = await account({ id: CAROL, username: "carol" });
  const bob = await account({ id: BOB, username: "bob", unlock: "pin", pinHash: await hashPassword("1234") });
  const harness = await mount([alice, carol, bob], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice, { expiresAt: now + 86_400_000 }), [BOB]: deviceEntry(bob, { expiresAt: now + 86_400_000 }) },
      { active: slot(alice, "sid-alice-limit", { expiresAt: now + 86_400_000 }) },
    ),
    "dev-c": deviceRecord(
      { [CAROL]: deviceEntry(carol, { expiresAt: now + 86_400_000 }), [BOB]: deviceEntry(bob, { expiresAt: now + 86_400_000 }) },
      { active: slot(carol, "sid-carol-limit", { expiresAt: now + 86_400_000 }) },
    ),
  });
  t.after(harness.close);
  profileAttempts.succeed(BOB);
  t.after(() => profileAttempts.succeed(BOB));
  const aliceSession = sessionCookie(alice, "sid-alice-limit", "dev-a", now + 86_400_000);
  const carolSession = sessionCookie(carol, "sid-carol-limit", "dev-c", now + 86_400_000);
  for (let count = 1; count <= 5; count += 1) {
    const response = await api(harness.base, "/api/profiles/switch", {
      method: "POST", session: aliceSession, ip: `10.0.0.${count}`, body: { id: BOB, pin: "9999" },
    });
    assert.equal(response.status, 401);
  }
  const sixth = await api(harness.base, "/api/profiles/switch", {
    method: "POST", session: carolSession, ip: "10.0.0.99", body: { id: BOB, pin: "9999" },
  });
  assert.equal(sixth.status, 401);
  assert.equal(profileAttempts.retryAfterMs(BOB), 30_000);
  const blocked = await api(harness.base, "/api/profiles/switch", {
    method: "POST", session: aliceSession, ip: "10.0.0.200", body: { id: BOB, password: "current-secret" },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "30");
  for (let count = 7; count <= 10; count += 1) {
    t.mock.timers.tick(profileAttempts.retryAfterMs(BOB));
    await api(harness.base, "/api/profiles/switch", {
      method: "POST", session: carolSession, body: { id: BOB, pin: "9999" },
    });
  }
  assert.equal(profileAttempts.pinLocked(BOB), true);
  t.mock.timers.tick(profileAttempts.retryAfterMs(BOB));
  const locked = await api(harness.base, "/api/profiles/switch", {
    method: "POST", session: aliceSession, body: { id: BOB, pin: "1234" },
  });
  assert.equal(locked.status, 403);
  assert.equal(await keyOf(locked), "err.pinLocked");
  const password = await api(harness.base, "/api/profiles/switch", {
    method: "POST", session: carolSession, body: { id: BOB, password: "current-secret" },
  });
  assert.equal(password.status, 200);
  assert.equal(profileAttempts.pinLocked(BOB), false);
});

test("expired and legacy entries take only the password and are renewed by it", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob" });
  const carol = await account({ id: CAROL, username: "carol" });
  const dave = await account({ id: DAVE, username: "dave" });
  const now = Date.now();
  const harness = await mount([alice, bob, carol, dave], {
    "dev-a": deviceRecord({
      [ALICE]: deviceEntry(alice, { expiresAt: now + 120_000 }),
      [BOB]: deviceEntry(bob, { expiresAt: now - 60_000 }),
      [CAROL]: deviceEntry(carol, { expiresAt: now + 120_000, legacy: true }),
      [DAVE]: deviceEntry(dave, { expiresAt: now - 31 * 24 * 60 * 60_000 }),
    }, { active: slot(alice, "sid-old") }),
  });
  t.after(harness.close);
  profileAttempts.succeed(BOB);
  profileAttempts.succeed(CAROL);
  t.after(() => {
    profileAttempts.succeed(BOB);
    profileAttempts.succeed(CAROL);
  });
  let session = sessionCookie(alice, "sid-old", "dev-a");

  const listed = await api(harness.base, "/api/profiles", { session });
  const body = await listed.json() as { profiles: Array<{ id: string; unlock: string; expired?: boolean }> };
  assert.deepEqual(body.profiles.map((entry) => [entry.id, entry.unlock, entry.expired]), [
    [ALICE, "none", undefined],
    [BOB, "password", true],
    [CAROL, "password", undefined],
  ]);

  const noPassword = await api(harness.base, "/api/profiles/switch", { method: "POST", session, body: { id: BOB } });
  assert.equal(noPassword.status, 401);
  assert.equal(await keyOf(noPassword), "err.badCredentials");

  const entered = await api(harness.base, "/api/profiles/switch", {
    method: "POST", session, body: { id: BOB, password: "current-secret" },
  });
  assert.equal(entered.status, 200);
  session = responseCookie(entered, SESSION_COOKIE)!;
  const renewed = harness.store.deviceAccounts()["dev-a"]!.entries[BOB]!;
  assert.ok(renewed.expiresAt > now + 60_000);

  const legacyWithoutPassword = await api(harness.base, "/api/profiles/switch", { method: "POST", session, body: { id: CAROL } });
  assert.equal(legacyWithoutPassword.status, 401);
  const legacy = await api(harness.base, "/api/profiles/switch", {
    method: "POST", session, body: { id: CAROL, password: "current-secret" },
  });
  assert.equal(legacy.status, 200);
  assert.equal("legacy" in harness.store.deviceAccounts()["dev-a"]!.entries[CAROL]!, false);
});

test("device-only switches leave one verifiable session and stop every revoked sid", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob" });
  const carol = await account({ id: CAROL, username: "carol" });
  const secret = "device-secret-value";
  const harness = await mount([alice, bob, carol], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob), [CAROL]: deviceEntry(carol) },
      { active: slot(alice, "sid-old"), credential: hashDeviceSecret(secret) },
    ),
  });
  t.after(harness.close);
  const device = deviceCookieValue("dev-a", secret);
  const oldSession = sessionCookie(alice, "sid-old", "dev-a");

  const first = await api(harness.base, "/api/profiles/switch", { method: "POST", device, body: { id: BOB } });
  assert.equal(first.status, 200);
  const firstToken = responseCookie(first, SESSION_COOKIE)!;
  const firstSession = readSession(bob.secret, firstToken)!;
  const old = await api(harness.base, "/api/auth/me", { session: oldSession });
  assert.equal(old.status, 401);

  const second = await api(harness.base, "/api/profiles/switch", { method: "POST", device, body: { id: CAROL } });
  assert.equal(second.status, 200);
  const secondToken = responseCookie(second, SESSION_COOKIE)!;
  const secondSession = readSession(carol.secret, secondToken)!;

  assert.deepEqual(harness.stopped, ["sid-old", firstSession.sid]);
  const verifies = (user: UserRecord, token: string) => {
    const parsed = readSession(user.secret, token);
    return Boolean(parsed && !findUserById(harness.store.users(), user.id)?.revoked?.[parsed.sid]);
  };
  assert.equal(verifies(alice, oldSession), false);
  assert.equal(verifies(bob, firstToken), false);
  assert.equal(verifies(carol, secondToken), true);
  assert.equal(readSession(carol.secret, secondToken)?.sid, secondSession.sid);
  const active = harness.store.deviceAccounts()["dev-a"]!.active!;
  assert.equal(active.sid, secondSession.sid);
  assert.equal(findUserById(harness.store.users(), ALICE)?.revoked?.["sid-old"] !== undefined, true);
  assert.equal(findUserById(harness.store.users(), BOB)?.revoked?.[firstSession.sid] !== undefined, true);
});

test("a child sees only secret-protected adults, cannot forget or sign out, and its latch outlives expiry", async (t) => {
  const child = await account({ id: ALICE, username: "child", child: true });
  const open = await account({ id: BOB, username: "open", unlock: "none" });
  const sibling = await account({ id: ERIN, username: "sibling", child: true, unlock: "password" });
  const pin = await account({ id: CAROL, username: "pin", unlock: "pin", pinHash: await hashPassword("1234") });
  const password = await account({ id: DAVE, username: "password", unlock: "password" });
  const passwordKey = "device-password";
  const harness = await mount([child, open, sibling, pin, password], {
    "dev-a": deviceRecord({
      [ALICE]: deviceEntry(child, { expiresAt: Date.now() + 120_000 }),
      [BOB]: deviceEntry(open),
      [CAROL]: deviceEntry(pin),
      [DAVE]: deviceEntry(password),
      [ERIN]: deviceEntry(sibling),
    }, { active: slot(child, "sid-child"), childLatch: true, credential: hashDeviceSecret(passwordKey) }),
  });
  t.after(harness.close);
  const session = sessionCookie(child, "sid-child", "dev-a");

  const listed = await api(harness.base, "/api/profiles", { session });
  const body = await listed.json() as { profiles: Array<{ id: string }>; canAdd: boolean; canSignOut: boolean; canRemove: boolean };
  assert.deepEqual(body.profiles.map((entry) => entry.id), [ALICE, CAROL, DAVE]);
  assert.equal(body.canAdd, false);
  assert.equal(body.canSignOut, false);
  assert.equal(body.canRemove, false);
  assert.equal((await api(harness.base, "/api/profiles/forget", { method: "POST", session, body: { id: CAROL, pin: "1234" } })).status, 403);
  assert.equal((await api(harness.base, "/api/auth/logout", { method: "POST", session, body: {} })).status, 403);

  await harness.store.update((state) => {
    const device = state.deviceAccounts!["dev-a"]!;
    device.active!.expiresAt = Date.now() - 1_000;
    device.entries[ALICE]!.expiresAt = Date.now() - 1_000;
  });
  const device = deviceCookieValue("dev-a", passwordKey);
  const afterExpiry = await api(harness.base, "/api/profiles", { device });
  assert.equal(afterExpiry.status, 200);
  const expiredBody = await afterExpiry.json() as { profiles: Array<{ id: string }>; canAdd: boolean; canSignOut: boolean; canRemove: boolean };
  assert.equal(expiredBody.profiles.some((entry) => entry.id === BOB), false);
  assert.equal(expiredBody.canAdd, false);
  assert.equal(expiredBody.canSignOut, false);
  assert.equal(expiredBody.canRemove, false);
  assert.equal((await api(harness.base, "/api/profiles/switch", { method: "POST", device, body: { id: BOB } })).status, 404);
  assert.equal((await api(harness.base, "/api/auth/logout", { method: "POST", device, body: {} })).status, 403);
});

test("a child alone may use only the default sign-out", async (t) => {
  const child = await account({ id: ALICE, username: "child", child: true });
  const secret = "child-only-device-secret";
  const now = Date.now();
  const harness = await mount([child], {
    "child-only": deviceRecord(
      { [ALICE]: deviceEntry(child, { expiresAt: now - EXPIRED_LISTING_MS - 100 }) },
      {
        active: slot(child, "sid-child", { expiresAt: now + 120_000 }),
        childLatch: true,
        credential: hashDeviceSecret(secret),
      },
    ),
  });
  t.after(harness.close);
  harness.registry.set("child-only", { sid: "sid-child", expiresAt: now + 240_000 });
  const session = sessionCookie(child, "sid-child", "child-only");
  const device = deviceCookieValue("child-only", secret);

  const listed = await api(harness.base, "/api/profiles", { session });
  assert.equal(listed.status, 200);
  const childOnly = await listed.json() as { canSignOut: boolean; canRemove: boolean };
  assert.equal(childOnly.canSignOut, true);
  assert.equal(childOnly.canRemove, false);

  for (const body of [{ device: true }, { everywhere: true }]) {
    const refused = await api(harness.base, "/api/auth/logout", {
      method: "POST",
      session,
      device,
      body,
    });
    assert.equal(refused.status, 403);
    assert.equal(await keyOf(refused), "err.notAllowed");
    assert.equal(harness.store.deviceAccounts()["child-only"]?.active?.sid, "sid-child");
  }

  const left = await api(harness.base, "/api/auth/logout", {
    method: "POST",
    session,
    device,
    body: {},
  });
  assert.equal(left.status, 200);
  assert.deepEqual(await left.json(), { remaining: 0 });
  assert.equal(harness.store.deviceAccounts()["child-only"], undefined);
  assert.equal(responseCookie(left, DEVICE_COOKIE), "");
});

test("sign-out forgets only the active entry and keeps the registry row until the last account", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob" });
  const secret = "secret-logout";
  const harness = await mount([alice, bob], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-signout"), credential: hashDeviceSecret(secret) },
    ),
  });
  t.after(harness.close);
  harness.registry.set("dev-a", { sid: "sid-signout", expiresAt: Date.now() + 120_000 });
  const session = sessionCookie(alice, "sid-signout", "dev-a");
  const first = await api(harness.base, "/api/auth/logout", { method: "POST", session, body: {} });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { remaining: 1 });
  assert.equal(first.headers.get("cache-control"), "private, no-store");
  assert.equal(harness.store.deviceAccounts()["dev-a"]!.entries[ALICE], undefined);
  assert.ok(harness.store.deviceAccounts()["dev-a"]!.entries[BOB]);
  assert.deepEqual(harness.deviceForgets, []);
  assert.equal(harness.registry.has("dev-a"), true);
  assert.equal(responseCookie(first, DEVICE_COOKIE), undefined, "the device cookie stays while entries remain");

  const device = deviceCookieValue("dev-a", secret);
  const entered = await api(harness.base, "/api/profiles/switch", { method: "POST", device, body: { id: BOB } });
  assert.equal(entered.status, 200);
  const bobSid = readSession(bob.secret, responseCookie(entered, SESSION_COOKIE)!)!.sid;
  const last = await api(harness.base, "/api/auth/logout", { method: "POST", device, body: {} });
  assert.equal(last.status, 200);
  assert.deepEqual(await last.json(), { remaining: 0 });
  assert.equal(harness.store.deviceAccounts()["dev-a"], undefined);
  assert.equal(responseCookie(last, DEVICE_COOKIE), "");
  assert.deepEqual(harness.deviceForgets, ["dev-a"]);
  assert.equal(harness.stopped.includes(bobSid), true);
});

test("device sign-out clears every account and both cookies, while everywhere needs a live session", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob" });
  const secret = "secret-all";
  const harness = await mount([alice, bob], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-all"), credential: hashDeviceSecret(secret) },
    ),
  });
  t.after(harness.close);
  const session = sessionCookie(alice, "sid-all", "dev-a");
  const cleared = await api(harness.base, "/api/auth/logout", { method: "POST", session, body: { device: true } });
  assert.equal(cleared.status, 204);
  assert.equal(harness.store.deviceAccounts()["dev-a"], undefined);
  assert.equal(responseCookie(cleared, SESSION_COOKIE), "");
  assert.equal(responseCookie(cleared, DEVICE_COOKIE), "");
  assert.deepEqual(harness.deviceForgets, ["dev-a"]);

  const device = deviceCookieValue("dev-a", secret);
  const elsewhere = await api(harness.base, "/api/auth/logout", { method: "POST", device, body: { everywhere: true } });
  assert.equal(elsewhere.status, 401);
  assert.equal(await keyOf(elsewhere), "err.notSignedIn");
});

test("forged, wrong-key and orphaned device cookies are refused", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const secret = "real-secret";
  const harness = await mount([alice], {
    "dev-a": deviceRecord({ [ALICE]: deviceEntry(alice) }, { credential: hashDeviceSecret(secret) }),
  });
  t.after(harness.close);
  for (const device of [
    deviceCookieValue("dev-a", "forged"),
    deviceCookieValue("dev-wrong", secret),
    deviceCookieValue("dev-deleted", secret),
    "malformed",
  ]) {
    const response = await api(harness.base, "/api/profiles", { device });
    assert.equal(response.status, 401, device);
  }
});

test("a device principal is stopped at the sign-in gate outside DEVICE_PATHS", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const secret = "gate-secret";
  const harness = await mount([alice], {
    "dev-a": deviceRecord({ [ALICE]: deviceEntry(alice) }, { credential: hashDeviceSecret(secret) }),
  });
  t.after(harness.close);
  const device = deviceCookieValue("dev-a", secret);
  assert.equal((await api(harness.base, "/api/profiles", { device })).status, 200);
  assert.equal((await api(harness.base, "/api/settings", { device })).status, 401);
  assert.equal((await api(harness.base, "/api/users", { device })).status, 401);
});

test("restricted mode lists nothing and refuses switch, forget and device sign-out", async (t) => {
  const previous = process.env.RESTRICTED_MODE;
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob" });
  const secret = "restricted-device-secret";
  const harness = await mount([alice, bob], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-r"), credential: hashDeviceSecret(secret) },
    ),
  });
  t.after(async () => {
    if (previous === undefined) delete process.env.RESTRICTED_MODE;
    else process.env.RESTRICTED_MODE = previous;
    await harness.close();
  });
  process.env.RESTRICTED_MODE = "1";
  const session = sessionCookie(alice, "sid-r", "dev-a");
  const device = deviceCookieValue("dev-a", secret);
  const listed = await api(harness.base, "/api/profiles", { session });
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { profiles: [], canAdd: false, canSignOut: true, canRemove: false });
  for (const request of [
    api(harness.base, "/api/profiles/switch", { method: "POST", session, body: { id: BOB } }),
    api(harness.base, "/api/profiles/forget", { method: "POST", session, body: { id: BOB } }),
    api(harness.base, "/api/auth/logout", { method: "POST", device, body: {} }),
    api(harness.base, "/api/auth/logout", { method: "POST", session, body: { device: true } }),
  ]) {
    const response = await request;
    assert.equal(response.status, 403);
    assert.equal(await keyOf(response), "err.restricted");
  }
});

test("pending credentials are promoted once and older pending secrets stop working", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob" });
  const current = "current-device-secret";
  const harness = await mount([alice, bob], {
    "dev-p": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-p"), credential: hashDeviceSecret(current) },
    ),
  });
  t.after(harness.close);
  const session = sessionCookie(alice, "sid-p", "dev-p");
  const first = await api(harness.base, "/api/auth/device", { method: "POST", session, body: {} });
  const second = await api(harness.base, "/api/auth/device", { method: "POST", session, body: {} });
  assert.equal(first.status, 204);
  assert.equal(second.status, 204);
  assert.equal(harness.store.deviceAccounts()["dev-p"]!.pending?.length, 2);
  const firstCookie = responseCookie(first, DEVICE_COOKIE)!;
  const secondCookie = responseCookie(second, DEVICE_COOKIE)!;
  const secondSecret = parseDeviceCookie(secondCookie)!.secret;

  const before = harness.writes;
  const promoted = await api(harness.base, "/api/profiles", { device: secondCookie });
  assert.equal(promoted.status, 200);
  assert.equal(harness.writes, before + 1);
  const record = harness.store.deviceAccounts()["dev-p"]!;
  assert.equal(record.credential, hashDeviceSecret(secondSecret));
  assert.equal(record.pending, undefined);
  assert.equal((await api(harness.base, "/api/profiles", { device: firstCookie })).status, 401);
  const after = harness.writes;
  assert.equal((await api(harness.base, "/api/profiles", { device: secondCookie })).status, 200);
  assert.equal(harness.writes, after, "an already promoted cookie does not write again");
});

test("a session without a record lists itself, issues a pending credential, then promotes it", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const harness = await mount([alice]);
  t.after(harness.close);
  const session = sessionCookie(alice, "sid-new", "dev-new");

  const before = await api(harness.base, "/api/profiles", { session });
  assert.equal(before.status, 200);
  assert.deepEqual(await before.json(), {
    profiles: [{ id: ALICE, username: "alice", unlock: "none", current: true }],
    canAdd: true,
    canSignOut: true,
    canRemove: true,
  });
  const meBefore = await api(harness.base, "/api/auth/me", { session });
  const me = await meBefore.json() as { canSwitch: boolean; deviceCredential: boolean };
  assert.equal(me.deviceCredential, false);
  assert.equal(me.canSwitch, true);

  const issued = await api(harness.base, "/api/auth/device", { method: "POST", session, body: {} });
  assert.equal(issued.status, 204);
  const device = responseCookie(issued, DEVICE_COOKIE)!;
  const record = harness.store.deviceAccounts()["dev-new"]!;
  assert.equal(record.active?.sid, "sid-new");
  assert.ok(record.entries[ALICE]);
  assert.equal(record.pending?.length, 1);
  assert.equal(record.credential, undefined);

  const withSession = await api(harness.base, "/api/profiles", { session });
  assert.equal(withSession.status, 200);
  assert.equal((await withSession.json() as { profiles: Array<{ current: boolean }> }).profiles[0]!.current, true);
  const presented = await api(harness.base, "/api/profiles", { device });
  assert.equal(presented.status, 200);
  assert.ok(harness.store.deviceAccounts()["dev-new"]!.credential);
});

test("a two-factor account without a PIN still needs the password and a code", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({
    id: BOB,
    username: "bob",
    twoFactor: factorRecord(FACTOR_SECRET, -1),
  });
  const harness = await mount([alice, bob], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-factor") },
    ),
  });
  t.after(harness.close);
  profileAttempts.succeed(BOB);
  t.after(() => profileAttempts.succeed(BOB));
  const session = sessionCookie(alice, "sid-factor", "dev-a");
  const prompt = await api(harness.base, "/api/profiles/switch", {
    method: "POST", session, body: { id: BOB, password: "current-secret" },
  });
  assert.equal(prompt.status, 403);
  assert.equal(await keyOf(prompt), "err.secondFactorRequired");
  const step = totpCounter(Date.now());
  const entered = await api(harness.base, "/api/profiles/switch", {
    method: "POST",
    session,
    body: { id: BOB, password: "current-secret", code: totpAt(FACTOR_SECRET, step) },
  });
  assert.equal(entered.status, 200);
  assert.equal(findUserById(harness.store.users(), BOB)?.twoFactor?.apps[0]?.lastStep, step);
});

test("a two-factor account with a PIN switches with the PIN and no code", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({
    id: BOB,
    username: "bob",
    unlock: "password",
    pinHash: await hashPassword("1234"),
    twoFactor: factorRecord(FACTOR_SECRET, -1),
  });
  const harness = await mount([alice, bob], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-pin-factor") },
    ),
  });
  profileAttempts.succeed(BOB);
  t.after(async () => {
    profileAttempts.succeed(BOB);
    await harness.close();
  });
  const session = sessionCookie(alice, "sid-pin-factor", "dev-a");

  const listed = await api(harness.base, "/api/profiles", { session });
  const listedBob = (await listed.json() as { profiles: Array<{ id: string; unlock: string }> }).profiles
    .find((profile) => profile.id === BOB);
  assert.equal(listedBob?.unlock, "pin");

  const entered = await api(harness.base, "/api/profiles/switch", {
    method: "POST",
    session,
    body: { id: BOB, pin: "1234" },
  });
  assert.equal(entered.status, 200);
  assert.equal(findUserById(harness.store.users(), BOB)?.twoFactor?.apps[0]?.lastStep, -1);
});

test("a target PIN changed while its hash is checked is refused", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob", unlock: "pin", pinHash: await hashPassword("1234") });
  const harness = await mount([alice, bob], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-race") },
    ),
  });
  t.after(harness.close);
  profileAttempts.succeed(BOB);
  t.after(() => profileAttempts.succeed(BOB));
  const nextHash = await hashPassword("5678");
  const original = harness.store.update.bind(harness.store);
  harness.beforeNextUpdate(async () => {
    await original((state) => {
      state.users = (state.users ?? []).map((user) => user.id === BOB ? { ...user, pinHash: nextHash } : user);
    });
  });
  const response = await api(harness.base, "/api/profiles/switch", {
    method: "POST",
    session: sessionCookie(alice, "sid-race", "dev-a"),
    body: { id: BOB, pin: "1234" },
  });
  assert.equal(response.status, 404);
  assert.deepEqual(harness.stopped, []);
});

test("wrong profile secrets and device credentials never appear in response bodies or logs", async (t) => {
  const previousStdout = process.env.LOG_STDOUT;
  process.env.LOG_STDOUT = "0";
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob", unlock: "pin", pinHash: await hashPassword("1234") });
  const secret = "do-not-leak-device-secret";
  const harness = await mount([alice, bob], {
    "dev-a": deviceRecord(
      { [ALICE]: deviceEntry(alice), [BOB]: deviceEntry(bob) },
      { active: slot(alice, "sid-leak"), credential: hashDeviceSecret(secret) },
    ),
  });
  t.after(async () => {
    if (previousStdout === undefined) delete process.env.LOG_STDOUT;
    else process.env.LOG_STDOUT = previousStdout;
    profileAttempts.succeed(BOB);
    await harness.close();
  });
  profileAttempts.succeed(BOB);
  await initLogger(harness.dir);
  const bodies: string[] = [];
  const device = deviceCookieValue("dev-a", secret);
  const failed = await api(harness.base, "/api/profiles/switch", {
    method: "POST", device, body: { id: BOB, pin: "9999" },
  });
  bodies.push(await failed.text());
  const switched = await api(harness.base, "/api/profiles/switch", {
    method: "POST", device, body: { id: BOB, pin: "1234" },
  });
  bodies.push(await switched.text());
  const recovery = await api(harness.base, "/api/auth/device", {
    method: "POST",
    session: responseCookie(switched, SESSION_COOKIE)!,
    body: {},
  });
  bodies.push(await recovery.text());
  const recoveredSecret = parseDeviceCookie(responseCookie(recovery, DEVICE_COOKIE)!)!.secret;
  await flushLog();
  const logs = await readFile(path.join(harness.dir, "app.log"), "utf8");
  const everything = `${bodies.join("\n")}\n${logs}`;
  for (const forbidden of [
    "1234", "9999", "scrypt$", secret, recoveredSecret,
    hashDeviceSecret(secret), hashDeviceSecret(recoveredSecret),
  ]) {
    assert.equal(everything.includes(forbidden), false, forbidden);
  }
});

test("marking the active account as a child sets the latch and filters a device-only profile list", async (t) => {
  const alice = await account({ id: ALICE, username: "alice", role: "admin" });
  const bob = await account({ id: BOB, username: "bob" });
  const carol = await account({ id: CAROL, username: "carol", unlock: "none" });
  const dave = await account({ id: DAVE, username: "dave", unlock: "password" });
  const secret = "child-device-secret";
  const harness = await mount([alice, bob, carol, dave], {
    "child-device": deviceRecord(
      {
        [BOB]: deviceEntry(bob),
        [CAROL]: deviceEntry(carol),
        [DAVE]: deviceEntry(dave),
      },
      { active: slot(bob, "bob-sid"), credential: hashDeviceSecret(secret) },
    ),
  });
  t.after(harness.close);
  const adminSession = createSession(alice.secret, alice.id, Date.now() + 120_000, "admin-session");
  const changed = await api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH",
    session: adminSession,
    body: { child: true },
  });
  assert.equal(changed.status, 200, await changed.clone().text());
  assert.equal(harness.store.deviceAccounts()["child-device"]?.childLatch, true);

  const listed = await api(harness.base, "/api/profiles", {
    device: deviceCookieValue("child-device", secret),
  });
  assert.equal(listed.status, 200);
  const body = await listed.json() as { profiles: Array<{ id: string }> };
  assert.deepEqual(body.profiles.map((profile) => profile.id), [BOB, DAVE]);
});

test("a one-off slot is not remembered after switching away", async (t) => {
  const alice = await account({ id: ALICE, username: "alice" });
  const bob = await account({ id: BOB, username: "bob", unlock: "none" });
  const secret = "one-off-device-secret";
  const harness = await mount([alice, bob], {
    "one-off-device": deviceRecord(
      { [BOB]: deviceEntry(bob) },
      {
        active: slot(alice, "one-off-sid", { remember: false }),
        credential: hashDeviceSecret(secret),
      },
    ),
  });
  t.after(harness.close);
  const switched = await api(harness.base, "/api/profiles/switch", {
    method: "POST",
    device: deviceCookieValue("one-off-device", secret),
    body: { id: BOB },
  });
  assert.equal(switched.status, 200);
  const record = harness.store.deviceAccounts()["one-off-device"]!;
  assert.equal(record.entries[ALICE], undefined);
  assert.ok(record.entries[BOB]);
  assert.equal(record.active?.userId, BOB);
  assert.equal(record.active?.remember, true);
});
