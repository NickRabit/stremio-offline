import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import {
  createSession, DEVICE_COOKIE, hashPassword, parseCookies, pruneRevoked, readSession,
  SESSION_COOKIE, sessionCookie, sessionLifetimeMs, sessionUserId, verifyPassword, type SessionInfo,
} from "../auth.js";
import {
  deviceCookieValue, hashDeviceSecret, matchCredential, parseDeviceCookie, type DeviceEntry, type DeviceRecord,
} from "../device-accounts.js";
import { deviceKeyOf, secretTag as deviceSecretTag } from "../devices.js";
import { configureClientAddresses, DEFAULT_CLIENT_ADDRESS_CONFIG } from "../client-address.js";
import { messageKeyOf } from "../errors.js";
import { flushLog, initLogger, readLog } from "../logger.js";
import { profileAttempts } from "../profile-attempts.js";
import { reconcilePendingSignIns } from "../sign-in-issuance.js";
import { SignInHistory, type SignInRecordInput } from "../sign-in-history.js";
import { SignInPolicy, type Actor } from "../sign-in-policy.js";
import { openAppDatabase, StorageError, type AppDatabase, type Statement } from "../storage/app-database.js";
import { Store, type UserPrefs } from "../store.js";
import { hashRecoveryCode, secretTag, totpAt, totpCounter } from "../totp.js";
import { findUserById, type Role, type UserRecord } from "../users.js";
import { privateAuthResponses, registerAuthRoutes } from "./auth.js";
import type { RouteContext } from "./context.js";

interface Harness {
  base: string;
  dir: string;
  store: Store;
  stopped: Array<string | undefined>;
  stoppedUsers: string[];
  forgottenUsers: string[];
  /** Which sweep ran, so a test can tell a session teardown from a whole-account one. */
  sweeps: string[];
  beforeNextUpdate(run: () => Promise<void>): void;
  audit?: AuditCapture;
  database?: AppDatabase;
  history?: SignInHistory;
  policy?: SignInPolicy;
  close(): Promise<void>;
}

interface AuditCapture {
  records: SignInRecordInput[];
}

interface RealDatabase {
  now(): number;
  wrap?(database: AppDatabase): AppDatabase;
}

interface MountOptions {
  dataDir?: string;
  vary?: string;
  audit?: AuditCapture;
  database?: boolean | RealDatabase;
  passwordChecks?: { count: number };
  serverId?: string;
}

/** The routes take everything they need from the context, so the app here is a real
 *  express instance with the same state the server passes in -- only the store is
 *  redirected to a throwaway directory. A `state` replaces the file it loads. */
const mount = async (state?: unknown, options: MountOptions = {}): Promise<Harness> => {
  const dir = options.dataDir ?? await mkdtemp(path.join(tmpdir(), "routes-auth-"));
  if (state) await writeFile(path.join(dir, "state.json"), JSON.stringify(state));
  const store = new Store(dir, dir);
  await store.load();
  const rawDatabase = options.database ? await openAppDatabase({ dataDir: dir }) : undefined;
  const database = rawDatabase && typeof options.database === "object" && options.database.wrap
    ? options.database.wrap(rawDatabase)
    : rawDatabase;
  const signInNow = typeof options.database === "object" ? options.database.now : Date.now;
  const history = database
    ? new SignInHistory({ now: signInNow })
    : undefined;
  const policy = database
    ? new SignInPolicy({ now: signInNow })
    : undefined;
  if (database && history && policy) {
    history.attachDatabase(database);
    policy.attachDatabase(database);
    await reconcilePendingSignIns({ store, policy });
  }
  let beforeUpdate: (() => Promise<void>) | undefined;
  const update = store.update.bind(store);
  store.update = async (mutator) => {
    const run = beforeUpdate;
    beforeUpdate = undefined;
    if (run) await run();
    return update(mutator);
  };
  const stopped: Array<string | undefined> = [];
  const stoppedUsers: string[] = [];
  const sweeps: string[] = [];
  const forgottenUsers: string[] = [];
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
    ...(options.serverId ? { serverId: options.serverId } : {}),
    ...(history ? { signInHistory: history } : {}),
    ...(policy ? { signInPolicy: policy } : {}),
    ...(options.audit ? {
      signInHistory: {
        record: async (input: SignInRecordInput) => {
          options.audit!.records.push(input);
          return `event-${options.audit!.records.length}`;
        },
      } as unknown as SignInHistory,
    } : {}),
    needsSetup: () => !store.users().length,
    currentSession,
    currentUser: (req) => {
      const session = currentSession(req);
      return session ? findUserById(store.users(), session.userId) : undefined;
    },
    currentDevice: (req) => {
      const cookie = parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE]);
      const session = currentSession(req);
      const key = session ? deviceKeyOf(session) : cookie?.key;
      if (!key) return undefined;
      const record = store.deviceAccounts()[key];
      if (!record) return session ? { key, record: undefined, session } : undefined;
      const credential = record && cookie?.key === key ? matchCredential(record, cookie.secret, Date.now()) : undefined;
      if (!session && !credential) return undefined;
      return { key, record, session, ...(credential ? { credential } : {}) };
    },
    isSecure: (req) => req.headers["x-forwarded-proto"] === "https" || req.protocol === "https",
    stopOwnedPlayback: async (sid) => { stopped.push(sid); },
    stopUserSessions: async (userId) => { stoppedUsers.push(userId); sweeps.push(`sessions:${userId}`); },
    forgetMediaPlayback: (userId) => { forgottenUsers.push(userId); },
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
  };
  const app = express();
  if (options.vary) app.use("/api/auth", (_req, res, next) => { res.setHeader("vary", options.vary!); next(); });
  app.use("/api/auth", privateAuthResponses);
  app.use(express.json());
  registerAuthRoutes(
    app,
    ctx,
    options.passwordChecks
      ? async (password, hash) => {
        options.passwordChecks!.count += 1;
        return verifyPassword(password, hash);
      }
      : undefined,
  );
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof retryAfterMs === "number" && retryAfterMs > 0) res.setHeader("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    dir,
    store,
    stopped,
    stoppedUsers, sweeps, forgottenUsers,
    audit: options.audit,
    database,
    history,
    policy,
    beforeNextUpdate: (run) => { beforeUpdate = run; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rawDatabase?.close();
      if (!options.dataDir) await rm(dir, { recursive: true, force: true });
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

const setCookies = (response: Response): string[] => {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const header = response.headers.get("set-cookie");
  return header ? header.split(/,\s*(?=[A-Za-z0-9_]+=)/) : [];
};

const cookieNamed = (response: Response, name: string): string =>
  setCookies(response).find((cookie) => cookie.startsWith(`${name}=`)) ?? "";

const keyOf = async (response: Response) => ((await response.json()) as { messageKey?: string }).messageKey;

interface SeedOptions {
  username?: string;
  id?: string;
  password?: string;
  secret?: string;
  disabled?: boolean;
  prefs?: Partial<UserPrefs>;
  role?: Role;
  child?: boolean;
  unlock?: UserRecord["unlock"];
  twoFactor?: UserRecord["twoFactor"];
  sessionDays?: number;
}

const seedUser = async (store: Store, options: SeedOptions = {}): Promise<UserRecord> => {
  const record: UserRecord = {
    id: options.id ?? "usr_00000001",
    username: options.username ?? "owner",
    passwordHash: await hashPassword(options.password ?? "current-secret"),
    secret: options.secret ?? "signing-secret",
    role: options.role ?? "admin",
    ...(options.sessionDays === undefined ? {} : { sessionDays: options.sessionDays }),
    ...(options.child ? { child: true } : {}),
    ...(options.unlock ? { unlock: options.unlock } : {}),
    ...(options.twoFactor ? { twoFactor: options.twoFactor } : {}),
    createdAt: "2026-01-01T00:00:00.000Z",
    permissions: { downloadToLibrary: true, downloadToDevice: true },
    permissionsVersion: 0,
    ...(options.disabled ? { disabled: true } : {}),
  };
  await store.update((state) => {
    state.users = [...(state.users ?? []), record];
    state.userData = { ...(state.userData ?? {}), [record.id]: { prefs: { ...(options.prefs ?? {}) }, favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {} } };
  });
  return record;
};

const deviceEntry = (user: UserRecord, expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000): DeviceEntry => ({
  secretTag: deviceSecretTag(user.secret),
  expiresAt,
  addedAt: Date.now() - 60_000,
});

const seedDevice = async (
  store: Store,
  key: string,
  record: Partial<DeviceRecord> = {},
): Promise<{ cookie: string; secret: string }> => {
  const secret = `${key}-device-secret`;
  await store.update((state) => {
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      [key]: {
        description: "Living room TV",
        entries: {},
        ...record,
        credential: hashDeviceSecret(secret),
      },
    };
  });
  return { cookie: `${DEVICE_COOKIE}=${deviceCookieValue(key, secret)}`, secret };
};

const currentCode = (secret: string) => totpAt(secret, totpCounter(Date.now()));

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

const nextCode = (secret: string, lastStep: number) =>
  totpAt(secret, Math.max(totpCounter(Date.now()), lastStep + 1));

const wrongCodeFor = (secret: string, lastStep: number): string => {
  const current = totpCounter(Date.now());
  const accepted = new Set([current - 1, current, current + 1].filter((step) => step > lastStep).map((step) => totpAt(secret, step)));
  let candidate = nextCode(secret, lastStep);
  while (accepted.has(candidate)) candidate = String((Number(candidate) + 1) % 1_000_000).padStart(6, "0");
  return candidate;
};

const hasDistinctCodes = (secret: string): boolean => {
  const current = totpCounter(Date.now());
  const codes = [-1, 0, 1, 2, 3].map((offset) => totpAt(secret, current + offset));
  return new Set(codes).size === codes.length;
};

/** The server draws the secret, and about three in a million repeat a code in a neighbouring step. Such a
 *  code is refused as ambiguous, so a test that needs its codes accepted takes a secret without a repeat. */
const setUpTwoFactor = async (harness: Harness, cookie: string, password: string): Promise<string> => {
  for (;;) {
    const setup = await api(harness.base, "/api/auth/two-factor/setup", {
      method: "POST", cookie, body: { currentPassword: password },
    });
    assert.equal(setup.status, 200);
    const { secret } = await setup.json() as { secret: string };
    if (hasDistinctCodes(secret)) return secret;
  }
};

const enableTwoFactor = async (
  harness: Harness,
  cookie: string,
  password: string,
): Promise<{ secret: string; recoveryCodes: string[]; cookie: string }> => {
  const secret = await setUpTwoFactor(harness, cookie, password);
  const enabled = await api(harness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie, body: { code: currentCode(secret) },
  });
  assert.equal(enabled.status, 200);
  const { recoveryCodes } = await enabled.json() as { recoveryCodes: string[] };
  const issued = parseCookies(enabled.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  return { secret, recoveryCodes, cookie: `${SESSION_COOKIE}=${issued}` };
};

const startCodeSignIn = async (harness: Harness, password: string, ip: string): Promise<string> => {
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password }, ip,
  });
  assert.equal(response.status, 401);
  const body = await response.json() as { messageKey?: string; challenge?: string };
  assert.equal(body.messageKey, "err.secondFactorRequired");
  return body.challenge!;
};

/** The oldest shape on disk: one account outside any list, with the personal data beside
 *  it. `Store.load()` is what turns it into the accounts shape. */
const singleAccountState = async (password = "current-secret", secret = "signing-secret") => ({
  schemaVersion: 2,
  addons: [],
  defaultsInstalled: true,
  settings: { uiLanguage: "cs", concurrentDownloads: 2 },
  auth: { username: "Ondra", passwordHash: await hashPassword(password), secret, isDefault: false },
  favorites: ["/media/film.mkv"],
  progress: { "movie:tt1": { position: 12, duration: 100, title: "Neco", updatedAt: "2026-01-01T00:00:00.000Z" } },
});

test("GET /api/auth/me answers the setup flag without a language, so the page keeps its own guess", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/auth/me");
  assert.equal(response.status, 200);
  // No account means no stored choice; the defaults' English would override the language the
  // desktop app or the browser gave the page.
  assert.deepEqual(await response.json(), { setup: true });
});

test("GET /api/auth/me names the server only to somebody signed in", async (t) => {
  const harness = await mount(await singleAccountState("migrated-secret", "migrated-signing-secret"), { serverId: "srv-1" });
  t.after(harness.close);
  const [owner] = harness.store.users();
  const stranger = await api(harness.base, "/api/auth/me");
  assert.equal(stranger.status, 401);
  assert.equal("serverId" in (await stranger.json() as object), false);
  const cookie = `${SESSION_COOKIE}=${createSession(owner!.secret, owner!.id, Date.now() + 60_000, "sid-id")}`;
  const mine = await api(harness.base, "/api/auth/me", { cookie });
  assert.equal((await mine.json() as { serverId?: string }).serverId, "srv-1");
});

test("GET /api/auth/me without a session is 401 and still carries the language", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  // The account is the only one there is, so the screen that is about to be shown speaks
  // its language even though nobody is signed in yet.
  await seedUser(harness.store, { prefs: { uiLanguage: "cs" } });
  const response = await api(harness.base, "/api/auth/me");
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Not signed in.", messageKey: "err.notSignedIn", language: "cs" });
});

test("every auth response is private and Vary keeps an existing value", async (t) => {
  const harness = await mount(undefined, { vary: "Accept-Encoding" });
  t.after(harness.close);
  const privateResponse = (response: Response) => {
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("pragma"), "no-cache");
    const vary = (response.headers.get("vary") ?? "").split(",").map((value) => value.trim().toLowerCase());
    assert.ok(vary.includes("accept-encoding"));
    assert.ok(vary.includes("cookie"));
  };

  privateResponse(await api(harness.base, "/api/auth/me"));
  privateResponse(await fetch(`${harness.base}/api/auth/setup`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{",
  }));
  privateResponse(await api(harness.base, "/api/auth/setup", {
    method: "POST", body: { username: "ab", password: "long-enough" },
  }));
  const created = await api(harness.base, "/api/auth/setup", {
    method: "POST", body: { username: "owner", password: "current-secret" },
  });
  privateResponse(created);
  privateResponse(await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "wrong" }, ip: "10.70.0.1",
  }));
  const token = parseCookies(created.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  privateResponse(await api(harness.base, "/api/auth/me", { cookie: `${SESSION_COOKIE}=${token}` }));
  const enabled = await enableTwoFactor(harness, `${SESSION_COOKIE}=${token}`, "current-secret");
  const step = harness.store.users()[0]!.twoFactor!.apps[0]!.lastStep;
  privateResponse(await api(harness.base, "/api/auth/two-factor/recovery-codes", {
    method: "POST", cookie: enabled.cookie, body: { code: wrongCodeFor(enabled.secret, step) },
  }));
});

test("POST /api/auth/setup refuses a short username and a short password", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const shortName = await api(harness.base, "/api/auth/setup", { method: "POST", body: { username: "ab", password: "longenough" } });
  assert.equal(shortName.status, 400);
  assert.equal(await keyOf(shortName), "auth.usernameTooShort");
  const shortPassword = await api(harness.base, "/api/auth/setup", { method: "POST", body: { username: "owner", password: "12345" } });
  assert.equal(shortPassword.status, 400);
  assert.equal(await keyOf(shortPassword), "auth.passwordTooShort");
  for (const [password, key] of [["short-pass", "auth.adminPasswordLength"], ["Password1234", "auth.passwordCommon"]]) {
    const response = await api(harness.base, "/api/auth/setup", { method: "POST", body: { username: "owner", password } });
    assert.equal(await keyOf(response), key);
  }
});

test("POST /api/auth/setup refuses once an account exists", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const created = await api(harness.base, "/api/auth/setup", { method: "POST", body: { username: "owner", password: "test-setup-secret1", language: "cs" } });
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { username: "owner", role: "admin", language: "cs" });
  const [record] = harness.store.users();
  assert.equal(harness.store.users().length, 1, "a fresh install ends up with one account");
  assert.equal(record?.username, "owner");
  assert.equal(record?.role, "admin");
  assert.deepEqual(record?.permissions, { downloadToLibrary: true, downloadToDevice: true });
  assert.equal(record?.permissionsVersion, 0);
  // The chosen language is a personal setting now, so it lands on the record's data.
  assert.equal(harness.store.prefs(record?.id).uiLanguage, "cs");
  assert.equal(harness.store.prefs(record?.id).audioLanguage, "cs");
  // The cookie the setup hands back is a session of the account it just made.
  const cookie = parseCookies(created.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  assert.equal(sessionUserId(cookie), record?.id);
  const again = await api(harness.base, "/api/auth/setup", { method: "POST", body: { username: "intruder", password: "test-setup-secret2" } });
  assert.equal(await keyOf(again), "err.setupDone");
});

test("two setups arriving together leave one account, not two administrators", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  // Hashing a password takes long enough for a second request to arrive in the middle of it,
  // so a check made before that await is a check both requests pass. Sent together, without
  // waiting for the first to answer, is exactly the shape that used to produce two.
  const [first, second] = await Promise.all([
    api(harness.base, "/api/auth/setup", { method: "POST", body: { username: "owner", password: "test-setup-secret1" } }),
    api(harness.base, "/api/auth/setup", { method: "POST", body: { username: "intruder", password: "test-setup-secret2" } }),
  ]);
  const [won, lost] = first.status === 201 ? [first, second] : [second, first];
  assert.equal(won.status, 201, `neither request won, got ${first.status} and ${second.status}`);
  assert.equal(await keyOf(lost), "err.setupDone", `the second request was not refused, got ${lost.status}`);
  assert.equal(harness.store.users().length, 1, "a fresh install ended up with more than one account");
});

test("the environment password is no longer a way in beside the stored one", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { username: "owner", password: "the-stored-one" });
  process.env.ADMIN_USERNAME = "owner";
  process.env.ADMIN_PASSWORD = "the-environment-one";
  t.after(() => { delete process.env.ADMIN_USERNAME; delete process.env.ADMIN_PASSWORD; });

  // An identity with no record cannot own a job, cannot be audited and cannot be disabled, so
  // an operator who can set a variable would outrank the switch without leaving a trace.
  // Recovery runs through ADMIN_PASSWORD_RESET, which resets a real account and says so.
  const viaEnv = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "the-environment-one" } });
  assert.equal(viaEnv.status, 401);
  assert.equal(await keyOf(viaEnv), "err.badCredentials");
  const stored = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "the-stored-one" } });
  assert.equal(stored.status, 200, "the account's own password still signs it in");
});

test("a rename through the password form cannot take a name another account answers to", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { username: "owner", password: "current-secret" });
  await seedUser(harness.store, { id: "usr_00000002", username: "alice", password: "jine-heslo", secret: "alice-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-rename")}`;

  // This endpoint renames as well as re-passwords, and a name is how somebody signs in: two
  // accounts called alice would hand the first match to both and leave the second unreachable.
  for (const username of ["alice", "ALICE"]) {
    const taken = await api(harness.base, "/api/auth/password", {
      method: "PATCH", cookie, body: { username, currentPassword: "current-secret", newPassword: "nove-dlouhe-heslo" },
    });
    assert.equal(taken.status, 409, username);
    assert.equal(await keyOf(taken), "err.usernameTaken");
  }
  assert.equal(findUserById(harness.store.users(), owner.id)?.username, "owner", "the rename was refused but written anyway");
  assert.ok(await verifyPassword("current-secret", findUserById(harness.store.users(), owner.id)!.passwordHash),
    "the password changed although the rename beside it was refused");

  const short = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie, body: { username: "ab", currentPassword: "current-secret", newPassword: "nove-dlouhe-heslo" },
  });
  assert.equal(short.status, 400);
  assert.equal(await keyOf(short), "auth.usernameTooShort");
});

test("the must-change flag travels to the interface, which has no other way to know", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "admin-set" });
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === owner.id ? { ...user, mustChangePassword: true } : user);
  });

  // Without it the interface renders the whole application and watches every call come back
  // refused, with nothing on screen to say why or what to do about it.
  const signedIn = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "admin-set" } });
  assert.equal(signedIn.status, 200);
  assert.equal((await signedIn.json() as { mustChangePassword?: boolean }).mustChangePassword, true);

  const cookie = parseCookies(signedIn.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  const me = await api(harness.base, "/api/auth/me", { cookie: `${SESSION_COOKIE}=${cookie}` });
  assert.equal((await me.json() as { mustChangePassword?: boolean }).mustChangePassword, true);

  const changed = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie: `${SESSION_COOKIE}=${cookie}`,
    body: { currentPassword: "admin-set", newPassword: "moje-vlastni" },
  });
  assert.equal((await changed.json() as { mustChangePassword?: boolean }).mustChangePassword, false, "the interface would keep showing the form");
});

test("setup claims the history an install had before it was sent back to the setup screen", async (t) => {
  // The old `admin/admin` account is thrown away at boot rather than migrated, so its owner
  // arrives here -- with every favourite, watchlist row, resume position and marker still at
  // the top level of the state, in the shape that predates accounts.
  const harness = await mount({
    settings: { uiLanguage: "en", concurrentDownloads: 4 },
    favorites: ["lib_1/Film"],
    watchlist: { "movie:tt1": { type: "movie", id: "tt1" } },
    progress: { "file:lib_1/Film.mkv": { position: 12, duration: 100 } },
    watchedSeries: { tt2: { name: "Show" } },
  });
  t.after(harness.close);

  const created = await api(harness.base, "/api/auth/setup", { method: "POST", body: { username: "owner", password: "test-setup-secret1", language: "cs" } });
  assert.equal(created.status, 201);
  const [record] = harness.store.users();

  const data = harness.store.userData(record!.id);
  assert.deepEqual(data.favorites, ["lib_1/Film"]);
  assert.deepEqual(Object.keys(data.watchlist), ["movie:tt1"]);
  assert.deepEqual(Object.keys(data.progress), ["file:lib_1/Film.mkv"]);
  assert.deepEqual(Object.keys(data.watchedSeries), ["tt2"]);
  // The language chosen on this screen wins over the one the old settings carried.
  assert.equal(harness.store.prefs(record!.id).uiLanguage, "cs");
  assert.equal("uiLanguage" in harness.store.settings(), false, "a personal key stayed on the instance half");
  assert.equal(harness.store.settings().concurrentDownloads, 4);
});

test("POST /api/auth/login answers 401, then 429 with retry-after after six failures", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "right-password" });
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "wrong-password" } });
    assert.equal(response.status, 401, `attempt ${attempt + 1}`);
    assert.equal(await keyOf(response), "err.badCredentials");
  }
  const blocked = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "right-password" } });
  assert.equal(blocked.status, 429);
  assert.equal(await keyOf(blocked), "err.tooManyAttempts");
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
});

test("varying X-Forwarded-For does not escape the direct peer's sign-in throttle", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "right-password" });
  try {
    configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await api(harness.base, "/api/auth/login", {
        method: "POST",
        body: { username: "owner", password: "wrong-password" },
        ip: `203.0.113.${attempt + 1}`,
      });
      assert.equal(response.status, 401);
    }
    const blocked = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "owner", password: "right-password" },
      ip: "198.51.100.1",
    });
    assert.equal(blocked.status, 429);
    assert.equal(await keyOf(blocked), "err.tooManyAttempts");
  } finally {
    configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG);
  }
});

test("trusted proxy clients get independent sign-in throttles", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "right-password" });
  try {
    configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await api(harness.base, "/api/auth/login", {
        method: "POST",
        body: { username: "owner", password: "wrong-password" },
        ip: "203.0.113.1",
      });
      assert.equal(response.status, 401);
    }
    const blocked = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "owner", password: "right-password" },
      ip: "203.0.113.1",
    });
    assert.equal(blocked.status, 429);
    const independent = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "owner", password: "right-password" },
      ip: "203.0.113.2",
    });
    assert.equal(independent.status, 200);
  } finally {
    configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG);
  }
});

test("an unresolved trusted-proxy client still has a sign-in throttle", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "right-password" });
  try {
    configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await api(harness.base, "/api/auth/login", {
        method: "POST",
        body: { username: "owner", password: "wrong-password" },
      });
      assert.equal(response.status, 401);
    }
    const blocked = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "owner", password: "right-password" },
    });
    assert.equal(blocked.status, 429);
  } finally {
    configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG);
  }
});

test("password sign-in reserves the normalized account at one address before hashing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "right-password" });

  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  try {
    const responses = await Promise.all(Array.from({ length: 20 }, (_value, index) => api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: index % 2 === 0 ? "owner" : "OWNER", password: "wrong-password" },
      ip: "10.11.0.1",
    })));
    assert.equal(responses.filter((response) => response.status === 401).length, 6);
    assert.equal(responses.filter((response) => response.status === 429).length, 14);
    assert.ok(responses.filter((response) => response.status === 429).every((response) => Number(response.headers.get("retry-after")) >= 1));
    const freshBrowser = await api(harness.base, "/api/auth/login", {
      method: "POST", body: { username: "owner", password: "right-password" }, ip: "10.11.0.2",
    });
    assert.equal(freshBrowser.status, 200);
  } finally {
    configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG);
  }
});

test("a successful sign-in does not clear failures recorded for another account at the same address", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "owner-password" });
  await seedUser(harness.store, { id: "usr_00000002", username: "alice", password: "alice-password", secret: "alice-secret" });
  const ip = "10.11.0.2";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await api(harness.base, "/api/auth/login", {
      method: "POST", body: { username: "owner", password: "wrong" }, ip,
    });
    assert.equal(response.status, 401);
  }
  const success = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "alice", password: "alice-password" }, ip,
  });
  assert.equal(success.status, 200);
  const sixth = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "nobody", password: "wrong" }, ip,
  });
  assert.equal(sixth.status, 401, "the successful attempt released itself, not the source's earlier failures");
  const blocked = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "another-missing-name", password: "wrong" }, ip,
  });
  assert.equal(blocked.status, 429);
  assert.equal(await keyOf(blocked), "err.tooManyAttempts");
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
});

test("signing in as the migrated user works and the cookie names the user id", async (t) => {
  const harness = await mount(await singleAccountState("migrated-secret", "migrated-signing-secret"));
  t.after(harness.close);
  const [owner] = harness.store.users();
  assert.equal(harness.store.users().length, 1, "the migration leaves the install with one account");
  const response = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "Ondra", password: "migrated-secret" }, ip: "10.1.0.1" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { username: "Ondra", role: "admin", mustChangePassword: false, twoFactor: false, twoFactorSetupRequired: false });
  const cookie = parseCookies(response.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  assert.equal(sessionUserId(cookie), owner?.id);
  assert.equal(readSession(owner?.secret ?? "", cookie)?.userId, owner?.id);
  // The language and the personal data came across with the account.
  const me = await api(harness.base, "/api/auth/me", { cookie: `${SESSION_COOKIE}=${cookie}` });
  assert.deepEqual(await me.json(), {
    id: owner!.id,
    username: "Ondra", role: "admin", language: "cs", mustChangePassword: false,
    child: false, catalogue: false, canSwitch: true, deviceCredential: false, hasPin: false, twoFactor: false,
    twoFactorSetupRequired: false, unlock: "password",
  });
  assert.deepEqual(harness.store.userData(owner?.id ?? "").progress, { "movie:tt1": { position: 12, duration: 100, title: "Neco", updatedAt: "2026-01-01T00:00:00.000Z" } });
});

test("the username signs in whatever its case, the way it was matched when the account was made", async (t) => {
  const harness = await mount(await singleAccountState("migrated-secret", "migrated-signing-secret"));
  t.after(harness.close);
  const [owner] = harness.store.users();
  const response = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "ONdra", password: "migrated-secret" }, ip: "10.1.0.4" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { username: "Ondra", role: "admin", mustChangePassword: false, twoFactor: false, twoFactorSetupRequired: false }, "the stored spelling is answered, not the typed one");
  const cookie = parseCookies(response.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  assert.equal(sessionUserId(cookie), owner?.id);
  const wrong = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "ONdra", password: "not-it" }, ip: "10.1.0.4" });
  assert.equal(wrong.status, 401);
  assert.equal(await keyOf(wrong), "err.badCredentials");
});

test("GET /api/auth/me reports device switching, credential state and whether this account has a PIN", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "owner-secret" });
  const other = await seedUser(harness.store, { id: "usr_00000002", username: "other", password: "other-secret", secret: "other-secret" });
  const pinHash = await hashPassword("2468");
  const deviceSecret = "me-device-secret";
  const entry = (user: UserRecord): DeviceEntry => ({
    secretTag: deviceSecretTag(user.secret),
    expiresAt: Date.now() + 60_000,
    addedAt: Date.now(),
  });
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === owner.id
      ? { ...user, pinHash, child: true, catalogue: true }
      : user.id === other.id ? { ...user, unlock: "password" } : user);
    const current = state.users ?? [];
    state.deviceAccounts = {
      "sid-me": {
        credential: hashDeviceSecret(deviceSecret),
        active: { userId: owner.id, sid: "sid-me", expiresAt: Date.now() + 60_000, remember: true },
        description: "Test browser",
        entries: {
          [owner.id]: entry(current.find((user) => user.id === owner.id)!),
          [other.id]: entry(current.find((user) => user.id === other.id)!),
        },
      } satisfies DeviceRecord,
    };
  });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-me")}`;

  const response = await api(harness.base, "/api/auth/me", { cookie });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    id: owner.id,
    username: "owner",
    role: "admin",
    language: "en",
    mustChangePassword: false,
    child: true,
    catalogue: true,
    canSwitch: true,
    deviceCredential: false,
    hasPin: true,
    twoFactor: false,
    twoFactorSetupRequired: false,
    unlock: "pin",
  });

  const withCredential = await api(harness.base, "/api/auth/me", {
    cookie: `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-me")}; ${DEVICE_COOKIE}=${deviceCookieValue("sid-me", deviceSecret)}`,
  });
  assert.equal((await withCredential.json() as { deviceCredential: boolean }).deviceCredential, true);

  await harness.store.update((state) => {
    delete state.deviceAccounts!["sid-me"]!.entries[other.id];
  });
  assert.equal((await (await api(harness.base, "/api/auth/me", { cookie })).json() as { canSwitch: boolean }).canSwitch, false);
});

test("PATCH /api/auth/pin sets and removes the caller's PIN without exposing its hash or length", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "owner-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-pin")}`;

  const set = await api(harness.base, "/api/auth/pin", {
    method: "PATCH", cookie, body: { currentPassword: "current-secret", pin: "1234" },
  });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { hasPin: true });
  const stored = findUserById(harness.store.users(), owner.id)!;
  assert.ok(stored.pinHash?.startsWith("scrypt$"));
  assert.equal(await verifyPassword("1234", stored.pinHash!), true);

  const removed = await api(harness.base, "/api/auth/pin", {
    method: "PATCH", cookie, body: { currentPassword: "current-secret", pin: null },
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { hasPin: false });
  assert.equal(findUserById(harness.store.users(), owner.id)?.pinHash, undefined);
});

test("PATCH /api/auth/pin refuses a wrong password and a malformed PIN", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "owner-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-pin-errors")}`;

  const wrong = await api(harness.base, "/api/auth/pin", {
    method: "PATCH", cookie, body: { currentPassword: "wrong", pin: "1234" },
  });
  assert.equal(await keyOf(wrong), "err.wrongCurrentPassword");
  for (const pin of ["123", "123456789", "12a4", 1234, undefined]) {
    const bad = await api(harness.base, "/api/auth/pin", {
      method: "PATCH", cookie, body: { currentPassword: "current-secret", pin },
    });
    assert.equal(bad.status, 400, String(pin));
    assert.equal(await keyOf(bad), "err.pinFormat");
  }
  assert.equal(findUserById(harness.store.users(), owner.id)?.pinHash, undefined);
});

test("PATCH /api/auth/unlock accepts none and pin without a PIN and reports the effective method", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret", unlock: "none" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-unlock-method")}`;

  const none = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie, body: { currentPassword: "current-secret", unlock: "none" },
  });
  assert.equal(none.status, 204);
  assert.equal(findUserById(harness.store.users(), owner.id)?.unlock, "none");
  const noneMe = await api(harness.base, "/api/auth/me", { cookie });
  assert.equal((await noneMe.json() as { unlock: string }).unlock, "none");

  const pin = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie, body: { currentPassword: "current-secret", unlock: "pin" },
  });
  assert.equal(pin.status, 204);
  assert.equal(findUserById(harness.store.users(), owner.id)?.unlock, "pin");
  const pinMe = await api(harness.base, "/api/auth/me", { cookie });
  assert.equal((await pinMe.json() as { unlock: string }).unlock, "password");

  const setPin = await api(harness.base, "/api/auth/pin", {
    method: "PATCH", cookie, body: { currentPassword: "current-secret", pin: "2468" },
  });
  assert.equal(setPin.status, 200);
  const pinSetMe = await api(harness.base, "/api/auth/me", { cookie });
  assert.equal((await pinSetMe.json() as { unlock: string }).unlock, "pin");
});

test("PATCH /api/auth/unlock refuses password, unavailable none and children", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const admin = await seedUser(harness.store, { id: "usr_00000001", username: "admin", role: "admin", password: "current-secret" });
  const twoFactor = await seedUser(harness.store, {
    id: "usr_00000002", username: "two-factor", role: "user", password: "current-secret",
    twoFactor: factorRecord("JBSWY3DPEHPK3PXP", -1),
  });
  const noPin = await seedUser(harness.store, { id: "usr_00000003", username: "no-pin", role: "user", password: "current-secret" });
  const child = await seedUser(harness.store, { id: "usr_00000004", username: "child", role: "user", child: true, unlock: "none", password: "current-secret" });
  const cookie = (user: UserRecord, sid: string) => `${SESSION_COOKIE}=${createSession(user.secret, user.id, Date.now() + 60_000, sid)}`;

  const adminNone = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie: cookie(admin, "sid-admin-unlock"), body: { currentPassword: "current-secret", unlock: "none" },
  });
  assert.equal(adminNone.status, 400);
  assert.equal(await keyOf(adminNone), "err.invalidRequest");

  const twoFactorNone = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie: cookie(twoFactor, "sid-factor-unlock"), body: { currentPassword: "current-secret", unlock: "none" },
  });
  assert.equal(twoFactorNone.status, 400);
  assert.equal(await keyOf(twoFactorNone), "err.invalidRequest");

  const password = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie: cookie(noPin, "sid-password-unlock"), body: { currentPassword: "current-secret", unlock: "password" },
  });
  assert.equal(password.status, 400);
  assert.deepEqual(await password.json(), {
    error: "The unlock method is none or pin.",
    messageKey: "err.invalidRequest",
  });
  assert.equal(findUserById(harness.store.users(), noPin.id)?.unlock, undefined);

  const invalid = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie: cookie(noPin, "sid-invalid-unlock"), body: { currentPassword: "current-secret", unlock: "face" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(await keyOf(invalid), "err.invalidRequest");

  const childRefused = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie: cookie(child, "sid-child-unlock"), body: { currentPassword: "current-secret", unlock: "pin" },
  });
  assert.equal(childRefused.status, 403);
  assert.equal(await keyOf(childRefused), "err.notAllowed");

  process.env.RESTRICTED_MODE = "1";
  t.after(() => { delete process.env.RESTRICTED_MODE; });
  const restricted = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie: cookie(noPin, "sid-restricted-unlock"), body: { currentPassword: "current-secret", unlock: "pin" },
  });
  assert.equal(restricted.status, 403);
  assert.equal(await keyOf(restricted), "err.restricted");
});

test("PATCH /api/auth/unlock shares the account password budget and re-checks the hash before writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret", unlock: "none" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-unlock-budget")}`;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const wrong = await api(harness.base, "/api/auth/unlock", {
      method: "PATCH", cookie, body: { currentPassword: "wrong", unlock: "pin" },
    });
    assert.equal(wrong.status, 400);
    assert.equal(await keyOf(wrong), "err.wrongCurrentPassword");
  }
  const blocked = await api(harness.base, "/api/auth/unlock", {
    method: "PATCH", cookie, body: { currentPassword: "current-secret", unlock: "pin" },
  });
  assert.equal(blocked.status, 429);
  assert.equal(await keyOf(blocked), "err.tooManyAttempts");
  assert.equal(findUserById(harness.store.users(), owner.id)?.unlock, "none");

  const changed = await mount();
  t.after(changed.close);
  const account = await seedUser(changed.store, { role: "user", password: "current-secret", unlock: "none" });
  const changedCookie = `${SESSION_COOKIE}=${createSession(account.secret, account.id, Date.now() + 60_000, "sid-unlock-race")}`;
  const replacement = await hashPassword("new-secret");
  changed.beforeNextUpdate(async () => {
    await changed.store.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === account.id
        ? { ...user, passwordHash: replacement }
        : user);
    });
  });
  const stale = await api(changed.base, "/api/auth/unlock", {
    method: "PATCH", cookie: changedCookie, body: { currentPassword: "current-secret", unlock: "pin" },
  });
  assert.equal(stale.status, 401);
  assert.equal(await keyOf(stale), "err.notSignedIn");
  assert.equal(findUserById(changed.store.users(), account.id)?.unlock, "none");
});

test("signed-in credential and factor checks share one bounded account budget without writing state", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret" });
  const initial = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-shared-budget")}`;
  const enabled = await enableTwoFactor(harness, initial, "current-secret");
  const file = path.join(harness.dir, "state.json");
  const before = await readFile(file, "utf8");
  const beforeMtime = (await stat(file)).mtimeMs;
  const failures: Array<() => Promise<Response>> = [
    () => api(harness.base, "/api/auth/pin", { method: "PATCH", cookie: enabled.cookie, body: { currentPassword: "wrong", pin: "1234" } }),
    () => api(harness.base, "/api/auth/password", { method: "PATCH", cookie: enabled.cookie, body: { currentPassword: "wrong", newPassword: "new-secret" } }),
    () => api(harness.base, "/api/auth/pin", { method: "PATCH", cookie: enabled.cookie, body: { currentPassword: "wrong", pin: "1234" } }),
    () => api(harness.base, "/api/auth/password", { method: "PATCH", cookie: enabled.cookie, body: { currentPassword: "wrong", newPassword: "new-secret" } }),
    () => api(harness.base, "/api/auth/two-factor", {
      method: "DELETE", cookie: enabled.cookie,
      body: { currentPassword: "current-secret", code: wrongCodeFor(enabled.secret, findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep) },
    }),
    () => api(harness.base, "/api/auth/two-factor", {
      method: "DELETE", cookie: enabled.cookie,
      body: { currentPassword: "current-secret", code: wrongCodeFor(enabled.secret, findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep) },
    }),
  ];
  for (const fail of failures) {
    const response = await fail();
    assert.ok([400, 401].includes(response.status), `got ${response.status}: ${await response.text()}`);
  }
  const blocked = await api(harness.base, "/api/auth/pin", {
    method: "PATCH", cookie: enabled.cookie, body: { currentPassword: "current-secret", pin: "1234" },
  });
  assert.equal(blocked.status, 429);
  assert.equal(await keyOf(blocked), "err.tooManyAttempts");
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal((await stat(file)).mtimeMs, beforeMtime);
});

test("setup, enable and recovery-code checks are each refused by the shared account budget", async (t) => {
  const setupHarness = await mount();
  t.after(setupHarness.close);
  const setupOwner = await seedUser(setupHarness.store, { role: "user", password: "current-secret" });
  const setupCookie = `${SESSION_COOKIE}=${createSession(setupOwner.secret, setupOwner.id, Date.now() + 60_000, "sid-setup-budget")}`;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(setupHarness.base, "/api/auth/two-factor/setup", {
      method: "POST", cookie: setupCookie, body: { currentPassword: "wrong" },
    });
    assert.equal(response.status, 400);
    assert.equal(await keyOf(response), "err.wrongCurrentPassword");
  }
  const setupBlocked = await api(setupHarness.base, "/api/auth/two-factor/setup", {
    method: "POST", cookie: setupCookie, body: { currentPassword: "current-secret" },
  });
  assert.equal(setupBlocked.status, 429);
  assert.equal(await keyOf(setupBlocked), "err.tooManyAttempts");
  assert.ok(Number(setupBlocked.headers.get("retry-after")) >= 1);

  const enableHarness = await mount();
  t.after(enableHarness.close);
  const enableOwner = await seedUser(enableHarness.store, { role: "user", password: "current-secret" });
  const enableCookie = `${SESSION_COOKIE}=${createSession(enableOwner.secret, enableOwner.id, Date.now() + 60_000, "sid-enable-budget")}`;
  const setup = await api(enableHarness.base, "/api/auth/two-factor/setup", {
    method: "POST", cookie: enableCookie, body: { currentPassword: "current-secret" },
  });
  const { secret } = await setup.json() as { secret: string };
  const wrong = wrongCodeFor(secret, -1);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(enableHarness.base, "/api/auth/two-factor/enable", {
      method: "POST", cookie: enableCookie, body: { code: wrong },
    });
    assert.equal(response.status, 400);
    assert.equal(await keyOf(response), "err.badCode");
  }
  const enableBlocked = await api(enableHarness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie: enableCookie, body: { code: currentCode(secret) },
  });
  assert.equal(enableBlocked.status, 429);
  assert.equal(await keyOf(enableBlocked), "err.tooManyAttempts");
  assert.ok(Number(enableBlocked.headers.get("retry-after")) >= 1);

  const recoveryHarness = await mount();
  t.after(recoveryHarness.close);
  const recoveryOwner = await seedUser(recoveryHarness.store, { role: "user", password: "current-secret" });
  const recoveryCookie = `${SESSION_COOKIE}=${createSession(recoveryOwner.secret, recoveryOwner.id, Date.now() + 60_000, "sid-recovery-budget")}`;
  const enabled = await enableTwoFactor(recoveryHarness, recoveryCookie, "current-secret");
  const step = findUserById(recoveryHarness.store.users(), recoveryOwner.id)!.twoFactor!.apps[0]!.lastStep;
  const wrongRecoveryCode = wrongCodeFor(enabled.secret, step);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(recoveryHarness.base, "/api/auth/two-factor/recovery-codes", {
      method: "POST", cookie: enabled.cookie, body: { code: wrongRecoveryCode },
    });
    assert.equal(response.status, 400);
    assert.equal(await keyOf(response), "err.badCode");
  }
  const recoveryBlocked = await api(recoveryHarness.base, "/api/auth/two-factor/recovery-codes", {
    method: "POST", cookie: enabled.cookie, body: { code: nextCode(enabled.secret, step) },
  });
  assert.equal(recoveryBlocked.status, 429);
  assert.equal(await keyOf(recoveryBlocked), "err.tooManyAttempts");
  assert.ok(Number(recoveryBlocked.headers.get("retry-after")) >= 1);
});

test("a password-only success does not wipe the wrong two-factor codes counted before it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-wipe")}`;
  const enabled = await enableTwoFactor(harness, cookie, "current-secret");
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const wrong = wrongCodeFor(enabled.secret, step);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const guess = () => api(harness.base, "/api/auth/two-factor/recovery-codes", { method: "POST", cookie: enabled.cookie, body: { code: wrong } });
  for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await guess()).status, 400);
  // The password alone is right: setting a PIN succeeds, and must not reset the count.
  const pin = await api(harness.base, "/api/auth/pin", { method: "PATCH", cookie: enabled.cookie, body: { currentPassword: "current-secret", pin: "4321" } });
  assert.equal(pin.status, 200);
  assert.equal((await guess()).status, 400, "the sixth wrong code is still answered");
  const blocked = await guess();
  assert.equal(blocked.status, 429, "and the codes before the PIN change still count towards the pause");
  assert.equal(await keyOf(blocked), "err.tooManyAttempts");
});

test("removing a PIN that is the unlock method falls back to password", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "owner-secret" });
  const pinHash = await hashPassword("1234");
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === owner.id ? { ...user, pinHash, unlock: "pin" } : user);
  });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-pin-remove")}`;

  const removed = await api(harness.base, "/api/auth/pin", {
    method: "PATCH", cookie, body: { currentPassword: "current-secret", pin: null },
  });
  assert.equal(removed.status, 200);
  const updated = findUserById(harness.store.users(), owner.id)!;
  assert.equal(updated.unlock, "password");
  assert.equal(updated.pinHash, undefined);
});

test("a successful password sign-in clears a locked profile PIN", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  for (let count = 0; count < 10; count += 1) profileAttempts.fail(owner.id);
  assert.equal(profileAttempts.pinLocked(owner.id), true);

  const response = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.3.0.1",
  });
  assert.equal(response.status, 200);
  assert.equal(profileAttempts.pinLocked(owner.id), false);
  assert.equal(profileAttempts.retryAfterMs(owner.id), 0);
});

test("a sign-in records when the account was last seen, and a sign-out leaves it there", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  assert.equal(findUserById(harness.store.users(), owner.id)?.lastSeenAt, undefined, "an account nobody signed in to has no such row");
  const wrong = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "not-it" }, ip: "10.2.0.1" });
  assert.equal(wrong.status, 401);
  assert.equal(findUserById(harness.store.users(), owner.id)?.lastSeenAt, undefined, "a refused sign-in is not a visit");
  const response = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.2.0.1" });
  assert.equal(response.status, 200);
  const seen = findUserById(harness.store.users(), owner.id)?.lastSeenAt;
  assert.ok(seen, "the sign-in is written down");
  assert.ok(!Number.isNaN(Date.parse(seen)), "it is a timestamp the interface can format");
  const cookie = `${SESSION_COOKIE}=${parseCookies(response.headers.get("set-cookie") ?? "")[SESSION_COOKIE]}`;
  const out = await api(harness.base, "/api/auth/logout", { method: "POST", cookie });
  assert.equal(out.status, 200);
  assert.equal(findUserById(harness.store.users(), owner.id)?.lastSeenAt, seen, "signing out does not clear the column");
});

test("a disabled account is refused exactly like a wrong password", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "current-secret", disabled: true });
  const response = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.1.0.2" });
  assert.equal(response.status, 401);
  assert.equal(await keyOf(response), "err.badCredentials", "a different answer would tell a guesser the account exists");
  assert.equal(response.headers.get("set-cookie"), null);
});

test("public sign-in routes record every outcome with the enabled account match", async (t) => {
  const audit: AuditCapture = { records: [] };
  const harness = await mount(undefined, { audit });
  t.after(harness.close);
  await initLogger(harness.dir);
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG));
  const owner = await seedUser(harness.store, { password: "current-secret" });
  await seedUser(harness.store, {
    id: "usr_00000002", username: "disabled", password: "current-secret", disabled: true,
  });

  for (const [username, password, ip] of [
    ["missing", "current-secret", "10.90.0.1"],
    ["disabled", "current-secret", "10.90.0.2"],
    ["owner", "wrong", "10.90.0.3"],
  ] as const) {
    const response = await api(harness.base, "/api/auth/login", { method: "POST", body: { username, password }, ip });
    assert.equal(response.status, 401);
  }
  assert.deepEqual(audit.records.slice(0, 3).map((record) => [record.outcome, record.userId]), [
    ["password_failed", undefined],
    ["password_failed", undefined],
    ["password_failed", owner.id],
  ]);

  const initial = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-audit")}`;
  const enabled = await enableTwoFactor(harness, initial, "current-secret");
  const required = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.90.0.4",
  });
  const requiredBody = await required.clone().json() as { messageKey?: string; challenge: string };
  assert.equal(requiredBody.messageKey, "err.secondFactorRequired");
  const challenge = requiredBody.challenge;
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const failed = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge, code: wrongCodeFor(enabled.secret, step) }, ip: "10.90.0.4",
  });
  assert.equal(await keyOf(failed), "err.badCode");
  const expired = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge: "not-a-challenge" }, ip: "10.90.0.4",
  });
  assert.equal(await keyOf(expired), "err.challengeExpired");
  const nextChallenge = await startCodeSignIn(harness, "current-secret", "10.90.0.4");
  const succeeded = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge: nextChallenge, code: nextCode(enabled.secret, step) }, ip: "10.90.0.4",
  });
  assert.equal(succeeded.status, 200);

  assert.deepEqual(audit.records.slice(3).map((record) => [record.outcome, record.userId]), [
    ["factor_required", owner.id],
    ["factor_failed", owner.id],
    ["challenge_expired", undefined],
    ["factor_required", owner.id],
    ["success", owner.id],
  ]);
  assert.equal(audit.records[1]?.typedName, "disabled");
  assert.equal(audit.records[1]?.userId, undefined);

  await flushLog();
  const failedLine = await readLog({ level: "WARN", search: "Failed sign-in" });
  assert.match(failedLine, /"event":"event-\d+"/);
  assert.doesNotMatch(failedLine, /"username"|"from"/);
});

test("a session signed out from the device list while changing the password stays out", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-revoked-midway")}`;
  // Another device signs this one out while its password is being hashed.
  harness.beforeNextUpdate(async () => {
    await harness.store.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === owner.id
        ? { ...user, revoked: { ...user.revoked, "sid-revoked-midway": Date.now() + 60_000 } }
        : user);
    });
  });
  const changed = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie, body: { currentPassword: "current-secret", newPassword: "a-brand-new-secret" },
  });
  assert.equal(changed.status, 401);
  assert.equal(changed.headers.get("set-cookie"), null);
  const live = findUserById(harness.store.users(), owner.id)!;
  assert.equal(live.secret, owner.secret, "the secret is not rotated");
  assert.ok(live.revoked?.["sid-revoked-midway"], "the sign-out stands");
});

test("a code rejected while committing the sign-in records one factor failure", async (t) => {
  const audit: AuditCapture = { records: [] };
  const harness = await mount(undefined, { audit });
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const initial = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-audit-commit")}`;
  const enabled = await enableTwoFactor(harness, initial, "current-secret");
  const challenge = await startCodeSignIn(harness, "current-secret", "10.91.0.1");
  harness.beforeNextUpdate(async () => {
    await harness.store.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === owner.id && user.twoFactor
        ? { ...user, twoFactor: { ...user.twoFactor, recovery: [] } }
        : user);
    });
  });
  const rejected = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge, recoveryCode: enabled.recoveryCodes[0] }, ip: "10.91.0.1",
  });
  assert.equal(rejected.status, 401);
  assert.equal(await keyOf(rejected), "err.badCode");
  assert.deepEqual(audit.records.map((record) => record.outcome), ["factor_required", "factor_failed"]);
  assert.equal(audit.records.filter((record) => record.outcome === "factor_failed").length, 1);
});

test("an auth throttle records a null account and leaves names and addresses in a fallback log", async (t) => {
  const audit: AuditCapture = { records: [] };
  const harness = await mount(undefined, { audit });
  t.after(harness.close);
  await initLogger(harness.dir);
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG));
  await seedUser(harness.store, { password: "current-secret" });
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(harness.base, "/api/auth/login", {
      method: "POST", body: { username: "owner", password: "wrong" }, ip: "10.92.0.1",
    });
    assert.equal(response.status, 401);
  }
  const throttled = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.92.0.1",
  });
  assert.equal(throttled.status, 429);
  assert.equal(audit.records.at(-1)?.outcome, "throttled");
  assert.equal(audit.records.at(-1)?.userId, undefined);

  const fallback = await mount();
  t.after(fallback.close);
  await initLogger(fallback.dir);
  const response = await api(fallback.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "wrong" }, ip: "10.92.0.2",
  });
  assert.equal(response.status, 401);
  await flushLog();
  const line = await readLog({ level: "WARN", search: "Failed sign-in" });
  assert.match(line, /"username":"owner"/);
  assert.match(line, /"from":"10\.92\.0\.2"/);
});

test("an unknown name and a wrong password answer the same way", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "current-secret" });
  const unknown = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "nikdo", password: "current-secret" }, ip: "10.1.0.3" });
  const wrong = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "owner", password: "spatne" }, ip: "10.1.0.3" });
  assert.equal(unknown.status, wrong.status);
  assert.deepEqual(await unknown.json(), await wrong.json());
  assert.equal(unknown.headers.get("set-cookie"), null);
  assert.equal(wrong.headers.get("set-cookie"), null);
});

test("POST /api/auth/logout with everywhere rotates only that account's secret", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "old-secret" });
  const other = await seedUser(harness.store, { id: "usr_00000002", username: "petr", password: "druhe-heslo", secret: "other-secret" });
  const otherSession = createSession(other.secret, other.id, Date.now() + 60_000, "sid-other");
  const cookie = sessionCookie(createSession("old-secret", owner.id, Date.now() + 60_000, "sid-everywhere"), true, false);
  const response = await api(harness.base, "/api/auth/logout", { method: "POST", body: { everywhere: true }, cookie });
  assert.equal(response.status, 204);
  const secret = findUserById(harness.store.users(), owner.id)?.secret;
  assert.ok(secret && secret !== "old-secret");
  const otherAfter = findUserById(harness.store.users(), other.id);
  assert.equal(otherAfter?.secret, "other-secret");
  assert.equal(readSession(otherAfter!.secret, otherSession)?.userId, other.id, "the other person's session still verifies");
  // Every device of that one account is swept, and nobody else's: "sign out everywhere"
  // stops the streams the other devices left running, not the whole instance's.
  assert.deepEqual(harness.stoppedUsers, [owner.id]);
  assert.deepEqual(harness.forgottenUsers, [owner.id]);
  assert.deepEqual(harness.stopped, []);
});

test("signing out everywhere leaves the account's downloads queued", async (t) => {
  // A queued download is owner-bound, not session-bound: it is queued precisely so it can
  // outlive the browser. Sweeping the whole account here would stop a film downloading
  // because somebody closed a laptop, so sign-out reaches only what is held open.
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "old-secret" });
  const cookie = sessionCookie(createSession("old-secret", owner.id, Date.now() + 60_000, "sid-queue"), true, false);

  const response = await api(harness.base, "/api/auth/logout", { method: "POST", body: { everywhere: true }, cookie });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.sweeps, [`sessions:${owner.id}`],
    "the session sweep runs; the full account sweep, which pauses downloads, does not");
});

test("POST /api/auth/logout without everywhere records the session id in revoked", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "old-secret" });
  const expiresAt = Date.now() + 60_000;
  const cookie = sessionCookie(createSession("old-secret", owner.id, expiresAt, "sid-single"), true, false);
  const before = Date.now();
  const response = await api(harness.base, "/api/auth/logout", { method: "POST", body: {}, cookie });
  assert.equal(response.status, 200);
  assert.equal(findUserById(harness.store.users(), owner.id)?.secret, "old-secret");
  const revokedUntil = findUserById(harness.store.users(), owner.id)?.revoked?.["sid-single"];
  assert.ok(revokedUntil && revokedUntil >= before + sessionLifetimeMs(owner));
  assert.deepEqual(harness.stopped, ["sid-single"]);
  assert.deepEqual(harness.forgottenUsers, [owner.id]);
});

test("logging out a shortened session outlives the original token", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "old-secret", sessionDays: 1 });
  const originalExpiry = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const shortened = createSession(
    owner.secret,
    owner.id,
    Date.now() + 24 * 60 * 60 * 1000,
    "sid-shortened",
    true,
    originalExpiry,
  );
  assert.equal(readSession(owner.secret, shortened)?.maxExpiresAt, originalExpiry);
  const cookie = sessionCookie(shortened, true, false, 24 * 60 * 60);

  const response = await api(harness.base, "/api/auth/logout", { method: "POST", body: {}, cookie });
  assert.equal(response.status, 200);
  const revokedUntil = findUserById(harness.store.users(), owner.id)?.revoked?.["sid-shortened"];
  assert.ok(revokedUntil && revokedUntil >= originalExpiry);

  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === owner.id
      ? { ...user, revoked: pruneRevoked(user.revoked) }
      : user);
  });
  const oldCopy = createSession(owner.secret, owner.id, originalExpiry, "sid-shortened", true, originalExpiry);
  const after = await api(harness.base, "/api/auth/me", { cookie: `${SESSION_COOKIE}=${oldCopy}` });
  assert.equal(after.status, 401);
});

test("PATCH /api/auth/password refuses a wrong current password and a short new one", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-password-form")}`;
  const wrong = await api(harness.base, "/api/auth/password", { method: "PATCH", cookie, body: { currentPassword: "not-it", newPassword: "long-enough" } });
  assert.equal(wrong.status, 400);
  assert.equal(await keyOf(wrong), "err.wrongCurrentPassword");
  const short = await api(harness.base, "/api/auth/password", { method: "PATCH", cookie, body: { currentPassword: "current-secret", newPassword: "12345" } });
  assert.equal(short.status, 400);
  assert.equal(await keyOf(short), "auth.newPasswordTooShort");
});

test("PATCH /api/auth/password rotates the caller's secret and leaves another account alone", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "old-secret" });
  const other = await seedUser(harness.store, { id: "usr_00000002", username: "petr", password: "druhe-heslo", secret: "other-secret" });
  const token = createSession("old-secret", owner.id, Date.now() + 60_000, "sid-password");
  const response = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie: `${SESSION_COOKIE}=${token}`,
    body: { currentPassword: "current-secret", newPassword: "nove-dlouhe-heslo" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { username: "owner", role: "admin", mustChangePassword: false, twoFactor: false, twoFactorSetupRequired: false });
  const changed = findUserById(harness.store.users(), owner.id);
  assert.ok(changed && changed.secret !== "old-secret", "every token issued before the change stops working");
  assert.ok(await verifyPassword("nove-dlouhe-heslo", changed.passwordHash));
  // The device that made the change is given a session of the new secret straight away.
  const issued = parseCookies(response.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  assert.equal(readSession(changed.secret, issued)?.userId, owner.id);
  assert.equal((await api(harness.base, "/api/auth/me", { cookie: `${SESSION_COOKIE}=${issued}` })).status, 200);
  assert.equal(findUserById(harness.store.users(), other.id)?.secret, "other-secret", "the other person is untouched");
  assert.deepEqual(harness.stoppedUsers, [owner.id], "every session of that account is swept, and only that account's");
});

test("PATCH /api/auth/password clears the must-change flag an administrator set", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "admin-set" });
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === owner.id ? { ...user, mustChangePassword: true } : user);
  });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-must-change")}`;

  const response = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie,
    body: { currentPassword: "admin-set", newPassword: "my-own-choice" },
  });

  assert.equal(response.status, 200);
  assert.equal(findUserById(harness.store.users(), owner.id)?.mustChangePassword, false,
    "the password is the account's own now, so nothing is left to change");
});

test("POST /api/auth/setup still works from the computer itself while the app is shared", async (t) => {
  const previous = process.env.HOST_CHECK;
  process.env.HOST_CHECK = "published";
  t.after(() => { if (previous === undefined) delete process.env.HOST_CHECK; else process.env.HOST_CHECK = previous; });
  const harness = await mount();
  t.after(harness.close);
  try {
    configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
    const created = await api(harness.base, "/api/auth/setup", {
      method: "POST",
      body: { username: "owner", password: "test-setup-secret1" },
      ip: "203.0.113.1",
    });
    assert.equal(created.status, 201, "the setup check uses the loopback socket, not the forwarding header");
  } finally {
    configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG);
  }
});

test("a password sign-in without a factor carries the setup requirement", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, { password: "current-secret" });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.10.0.1",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    username: "owner", role: "admin", mustChangePassword: false, twoFactor: false, twoFactorSetupRequired: false,
  });
});

test("remembered sign-ins use the account lifetime while browser sessions stay one day", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", sessionDays: 7 });

  const remembered = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret", remember: true }, ip: "10.11.0.1",
  });
  assert.equal(remembered.status, 200);
  const weekCookie = remembered.headers.get("set-cookie") ?? "";
  assert.match(weekCookie, /Max-Age=604800/);
  const weekToken = parseCookies(weekCookie)[SESSION_COOKIE];
  const week = readSession(owner.secret, weekToken);
  assert.ok(week && Math.abs(week.expiresAt - (Date.now() + 7 * 24 * 60 * 60 * 1000)) < 1_000);

  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === owner.id ? { ...user, sessionDays: 0 } : user);
  });
  const unlimited = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret", remember: true }, ip: "10.11.0.2",
  });
  assert.equal(unlimited.status, 200);
  const unlimitedCookie = unlimited.headers.get("set-cookie") ?? "";
  assert.match(unlimitedCookie, /Max-Age=34560000/);
  const unlimitedToken = parseCookies(unlimitedCookie)[SESSION_COOKIE];
  const forever = readSession(owner.secret, unlimitedToken);
  assert.ok(forever && Math.abs(forever.expiresAt - (Date.now() + 400 * 24 * 60 * 60 * 1000)) < 1_000);

  const browser = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.11.0.3",
  });
  assert.equal(browser.status, 200);
  const browserCookie = cookieNamed(browser, SESSION_COOKIE);
  assert.doesNotMatch(browserCookie, /Max-Age/i);
  const browserToken = readSession(owner.secret, parseCookies(browserCookie)[SESSION_COOKIE]);
  assert.ok(browserToken && Math.abs(browserToken.expiresAt - (Date.now() + 24 * 60 * 60 * 1000)) < 1_000);
});

test("two-factor enrolment refreshes the caller session and moves unlock none to password", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret", unlock: "none" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-enrol")}`;

  const wrongPassword = await api(harness.base, "/api/auth/two-factor/setup", {
    method: "POST", cookie, body: { currentPassword: "wrong" },
  });
  assert.equal(wrongPassword.status, 400);
  assert.equal(await keyOf(wrongPassword), "err.wrongCurrentPassword");

  const setup = await api(harness.base, "/api/auth/two-factor/setup", {
    method: "POST", cookie, body: { currentPassword: "current-secret" },
  });
  assert.equal(setup.status, 200);
  const setupBody = await setup.json() as { secret: string; otpauthUri: string };
  assert.match(setupBody.secret, /^[A-Z2-7]{32}$/);
  assert.match(setupBody.otpauthUri, /^otpauth:\/\/totp\/Stremio%20Offline:owner\?secret=/);

  const right = currentCode(setupBody.secret);
  const wrong = wrongCodeFor(setupBody.secret, -1);
  const refused = await api(harness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie, body: { code: wrong },
  });
  assert.equal(refused.status, 400);
  assert.equal(await keyOf(refused), "err.badCode");

  const enabled = await api(harness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie, body: { code: right },
  });
  assert.equal(enabled.status, 200);
  const enabledBody = await enabled.json() as { recoveryCodes: string[] };
  assert.equal(enabledBody.recoveryCodes.length, 10);
  assert.deepEqual(harness.stoppedUsers, [owner.id]);

  const oldSession = await api(harness.base, "/api/auth/me", { cookie });
  assert.equal(oldSession.status, 401);
  const issued = parseCookies(enabled.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  const newSession = await api(harness.base, "/api/auth/me", { cookie: `${SESSION_COOKIE}=${issued}` });
  assert.equal(newSession.status, 200);
  const meText = await newSession.text();
  const me = JSON.parse(meText) as { twoFactor?: boolean };
  assert.equal(me.twoFactor, true);
  assert.equal(meText.includes(setupBody.secret), false);
  assert.equal(meText.includes(enabledBody.recoveryCodes[0]!), false);
  const status = await api(harness.base, "/api/auth/two-factor", { cookie: `${SESSION_COOKIE}=${issued}` });
  const statusBody = await status.json() as {
    enabled: boolean; required: boolean; enabledAt: string; recoveryCodesLeft: number;
    apps: Array<{ id: string; name: string; addedAt: string }>;
  };
  assert.deepEqual(statusBody, {
    enabled: true,
    required: false,
    enabledAt: findUserById(harness.store.users(), owner.id)!.twoFactor!.enabledAt,
    recoveryCodesLeft: 10,
    apps: [{
      id: findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.id,
      name: "",
      addedAt: findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.addedAt,
    }],
  });
  const stored = findUserById(harness.store.users(), owner.id)!;
  assert.equal(stored.unlock, "password");
  assert.equal(stored.permissionsVersion, 1);
  assert.equal(stored.twoFactor?.apps[0]?.secret, setupBody.secret);
  assert.notEqual(stored.secret, owner.secret);
});

test("the second sign-in step writes once, consumes TOTP once and spends recovery codes once", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const initialCookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-initial")}`;
  const enabled = await enableTwoFactor(harness, initialCookie, "current-secret");

  const challenge = await startCodeSignIn(harness, "current-secret", "10.20.0.1");
  const file = path.join(harness.dir, "state.json");
  const beforeContents = await readFile(file, "utf8");
  const beforeMtime = (await stat(file)).mtimeMs;
  const stepBefore = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const wrong = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge, code: wrongCodeFor(enabled.secret, stepBefore) }, ip: "10.20.0.1",
  });
  assert.equal(wrong.status, 401);
  assert.equal(await keyOf(wrong), "err.badCode");
  assert.equal(await readFile(file, "utf8"), beforeContents);
  assert.equal((await stat(file)).mtimeMs, beforeMtime);

  const freshChallenge = await startCodeSignIn(harness, "current-secret", "10.20.0.1");
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const code = nextCode(enabled.secret, step);
  const signedIn = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge: freshChallenge, code }, ip: "10.20.0.1",
  });
  assert.equal(signedIn.status, 200);
  assert.ok(signedIn.headers.get("set-cookie"));

  const replayChallenge = await startCodeSignIn(harness, "current-secret", "10.20.0.1");
  const replay = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge: replayChallenge, code }, ip: "10.20.0.1",
  });
  assert.equal(replay.status, 401);
  assert.equal(await keyOf(replay), "err.badCode");

  const recoveryChallenge = await startCodeSignIn(harness, "current-secret", "10.20.0.1");
  const recovery = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge: recoveryChallenge, recoveryCode: enabled.recoveryCodes[0] }, ip: "10.20.0.1",
  });
  assert.equal(recovery.status, 200);
  const recoveryBody = await recovery.json() as { recoveryCodesLeft?: number; twoFactor?: boolean };
  assert.equal(recoveryBody.recoveryCodesLeft, 9);
  assert.equal(recoveryBody.twoFactor, true, "the answer says the factor is on, for a client whose /auth/me read fails");
  assert.ok(recovery.headers.get("set-cookie"));

  const usedAgainChallenge = await startCodeSignIn(harness, "current-secret", "10.20.0.1");
  const usedAgain = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge: usedAgainChallenge, recoveryCode: enabled.recoveryCodes[0] }, ip: "10.20.0.1",
  });
  assert.equal(usedAgain.status, 401);
  assert.equal(await keyOf(usedAgain), "err.badCode");
});

test("five wrong codes void the challenge even when the sixth code is right", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-five")}`;
  const enabled = await enableTwoFactor(harness, cookie, "current-secret");
  const challenge = await startCodeSignIn(harness, "current-secret", "10.30.0.1");
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const wrong = wrongCodeFor(enabled.secret, step);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await api(harness.base, "/api/auth/login/code", {
      method: "POST", body: { challenge, code: wrong }, ip: "10.30.0.1",
    });
    assert.equal(response.status, 401);
    assert.equal(await keyOf(response), "err.badCode");
  }
  const sixth = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge, code: nextCode(enabled.secret, step) }, ip: "10.30.0.1",
  });
  assert.equal(sixth.status, 401);
  assert.equal(await keyOf(sixth), "err.challengeExpired");
});

test("an expired issued challenge leaves the source budget available for a fresh sign-in", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const harness = await mount();
  t.after(harness.close);
  await seedUser(harness.store, {
    twoFactor: factorRecord("JBSWY3DPEHPK3PXP", -1),
  });
  const ip = "10.31.0.2";
  const challenge = await startCodeSignIn(harness, "current-secret", ip);
  t.mock.timers.tick(6 * 60_000);
  for (let index = 0; index < 7; index++) {
    const response = await api(harness.base, "/api/auth/login/code", {
      method: "POST", body: { challenge, code: "000000" }, ip,
    });
    assert.equal(await keyOf(response), "err.challengeExpired");
  }
  await startCodeSignIn(harness, "current-secret", ip);
});

test("wrong sign-in challenges consume the source budget before another challenge is read", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const ip = "10.31.0.1";
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(harness.base, "/api/auth/login/code", {
      method: "POST", body: { challenge: `bad-${attempt}`, code: "000000" }, ip,
    });
    assert.equal(response.status, 401);
    assert.equal(await keyOf(response), "err.challengeExpired");
  }
  const blocked = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge: "another-bad-challenge", code: "000000" }, ip,
  });
  assert.equal(blocked.status, 429);
  assert.equal(await keyOf(blocked), "err.tooManyAttempts");
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
});

test("earlier password failures do not make a correct two-step sign-in unusable", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const initial = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-multistep")}`;
  const enabled = await enableTwoFactor(harness, initial, "current-secret");
  const ip = "10.31.0.2";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await api(harness.base, "/api/auth/login", {
      method: "POST", body: { username: "owner", password: "wrong" }, ip,
    });
    assert.equal(response.status, 401);
  }
  const challenge = await startCodeSignIn(harness, "current-secret", ip);
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const signedIn = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge, code: nextCode(enabled.secret, step) }, ip,
  });
  assert.equal(signedIn.status, 200);
});

test("a password change between the two sign-in steps voids the challenge", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-before-change")}`;
  const enabled = await enableTwoFactor(harness, cookie, "current-secret");
  const challenge = await startCodeSignIn(harness, "current-secret", "10.40.0.1");
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const changed = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie: enabled.cookie,
    body: { currentPassword: "current-secret", newPassword: "changed-secret", code: nextCode(enabled.secret, step) },
  });
  assert.equal(changed.status, 200);
  const response = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge, recoveryCode: enabled.recoveryCodes[0] }, ip: "10.40.0.1",
  });
  assert.equal(response.status, 401);
  assert.equal(await keyOf(response), "err.challengeExpired");
});

test("changing the password with a factor requires a current code or recovery code", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-password-factor")}`;
  const enabled = await enableTwoFactor(harness, cookie, "current-secret");
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const noCode = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie: enabled.cookie,
    body: { currentPassword: "current-secret", newPassword: "new-private-secret" },
  });
  assert.equal(noCode.status, 400);
  assert.equal(await keyOf(noCode), "err.codeRequired");
  const wrong = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie: enabled.cookie,
    body: { currentPassword: "current-secret", newPassword: "new-private-secret", code: wrongCodeFor(enabled.secret, step) },
  });
  assert.equal(wrong.status, 400);
  assert.equal(await keyOf(wrong), "err.badCode");
  const changed = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie: enabled.cookie,
    body: { currentPassword: "current-secret", newPassword: "new-private-secret", code: nextCode(enabled.secret, step) },
  });
  assert.equal(changed.status, 200);
});

test("turning two-factor off requires both secrets and then password-only sign-in works", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-disable")}`;
  const enabled = await enableTwoFactor(harness, cookie, "current-secret");
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const noCode = await api(harness.base, "/api/auth/two-factor", {
    method: "DELETE", cookie: enabled.cookie, body: { currentPassword: "current-secret" },
  });
  assert.equal(noCode.status, 400);
  assert.equal(await keyOf(noCode), "err.codeRequired");
  const wrong = await api(harness.base, "/api/auth/two-factor", {
    method: "DELETE", cookie: enabled.cookie,
    body: { currentPassword: "current-secret", code: wrongCodeFor(enabled.secret, step) },
  });
  assert.equal(wrong.status, 400);
  assert.equal(await keyOf(wrong), "err.badCode");
  const removed = await api(harness.base, "/api/auth/two-factor", {
    method: "DELETE", cookie: enabled.cookie,
    body: { currentPassword: "current-secret", code: nextCode(enabled.secret, step) },
  });
  assert.equal(removed.status, 204);
  const login = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.50.0.1",
  });
  assert.equal(login.status, 200);
});

test("recovery codes require TOTP to regenerate and invalidate the old set", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-recovery")}`;
  const enabled = await enableTwoFactor(harness, cookie, "current-secret");
  const refused = await api(harness.base, "/api/auth/two-factor/recovery-codes", {
    method: "POST", cookie: enabled.cookie, body: { code: enabled.recoveryCodes[0] },
  });
  assert.equal(refused.status, 400);
  assert.equal(await keyOf(refused), "err.badCode");
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  await harness.store.update((state) => {
    state.pendingSignIns = [{
      id: "interrupted", at: Date.now(), userId: owner.id, device: "Unknown",
      recovery: { hash: hashRecoveryCode(enabled.recoveryCodes[0]!), secretTag: secretTag(harness.store.users()[0]!.secret) },
    }];
  });
  const regenerated = await api(harness.base, "/api/auth/two-factor/recovery-codes", {
    method: "POST", cookie: enabled.cookie, body: { code: nextCode(enabled.secret, step) },
  });
  assert.equal(regenerated.status, 200);
  assert.equal(harness.store.pendingSignIns()[0]?.recovery, undefined);
  const recoveryCodes = (await regenerated.json() as { recoveryCodes: string[] }).recoveryCodes;
  assert.equal(recoveryCodes.length, 10);
  const challenge = await startCodeSignIn(harness, "current-secret", "10.60.0.1");
  const old = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge, recoveryCode: enabled.recoveryCodes[0] }, ip: "10.60.0.1",
  });
  assert.equal(old.status, 401);
  assert.equal(await keyOf(old), "err.badCode");
});

test("a child cannot start two-factor setup", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const child = await seedUser(harness.store, { role: "user", child: true, password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(child.secret, child.id, Date.now() + 60_000, "sid-child")}`;
  const response = await api(harness.base, "/api/auth/two-factor/setup", {
    method: "POST", cookie, body: { currentPassword: "current-secret" },
  });
  assert.equal(response.status, 403);
  assert.equal(await keyOf(response), "err.twoFactorNotForChild");
});

test("an administrator cannot turn off a required factor", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-required")}`;
  const enabled = await enableTwoFactor(harness, cookie, "current-secret");
  await harness.store.update((state) => { state.settings.requireAdminTwoFactor = true; });
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;
  const response = await api(harness.base, "/api/auth/two-factor", {
    method: "DELETE", cookie: enabled.cookie,
    body: { currentPassword: "current-secret", code: nextCode(enabled.secret, step) },
  });
  assert.equal(response.status, 409);
  assert.equal(await keyOf(response), "err.twoFactorRequired");
});

test("enabling or removing the factor from a session whose secret was rotated meanwhile issues nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-race")}`;
  const setup = await api(harness.base, "/api/auth/two-factor/setup", { method: "POST", cookie, body: { currentPassword: "current-secret" } });
  const { secret } = await setup.json() as { secret: string };
  const enabling = api(harness.base, "/api/auth/two-factor/enable", { method: "POST", cookie, body: { code: currentCode(secret) } });
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === owner.id ? { ...user, secret: "rotated-by-reset" } : user);
  });
  const refused = await enabling;
  // The session check at the door may already refuse; either way nothing is enabled or issued.
  assert.equal(refused.status, 401);
  assert.equal(refused.headers.get("set-cookie"), null);
  const stored = findUserById(harness.store.users(), owner.id)!;
  assert.equal(stored.twoFactor, undefined);
  assert.equal(stored.secret, "rotated-by-reset");
});

test("self-service credential and factor mutators reject a child flag set while they verify", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret", secret: "child-race-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-child-race")}`;
  const setChild = async (child: boolean) => {
    await harness.store.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === owner.id ? { ...user, child } : user);
    });
  };

  const secret = await setUpTwoFactor(harness, cookie, "current-secret");
  harness.beforeNextUpdate(() => setChild(true));
  const enableRefused = await api(harness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie, body: { code: currentCode(secret) },
  });
  assert.equal(enableRefused.status, 403);
  assert.equal(await keyOf(enableRefused), "err.twoFactorNotForChild");
  assert.equal(findUserById(harness.store.users(), owner.id)?.twoFactor, undefined);
  await setChild(false);

  const enabled = await api(harness.base, "/api/auth/two-factor/enable", {
    method: "POST", cookie, body: { code: currentCode(secret) },
  });
  assert.equal(enabled.status, 200);
  const issued = `${SESSION_COOKIE}=${parseCookies(enabled.headers.get("set-cookie") ?? "")[SESSION_COOKIE]}`;
  const currentSecret = findUserById(harness.store.users(), owner.id)?.secret;
  assert.ok(currentSecret);
  const step = findUserById(harness.store.users(), owner.id)!.twoFactor!.apps[0]!.lastStep;

  harness.beforeNextUpdate(() => setChild(true));
  const recoveryRefused = await api(harness.base, "/api/auth/two-factor/recovery-codes", {
    method: "POST", cookie: issued, body: { code: nextCode(secret, step) },
  });
  assert.equal(recoveryRefused.status, 403);
  assert.equal(await keyOf(recoveryRefused), "err.twoFactorNotForChild");
  assert.equal(findUserById(harness.store.users(), owner.id)?.twoFactor?.recovery.length, 10);
  await setChild(false);

  harness.beforeNextUpdate(() => setChild(true));
  const disableRefused = await api(harness.base, "/api/auth/two-factor", {
    method: "DELETE", cookie: issued, body: { currentPassword: "current-secret", code: nextCode(secret, step) },
  });
  assert.equal(disableRefused.status, 403);
  assert.equal(await keyOf(disableRefused), "err.twoFactorNotForChild");
  assert.ok(findUserById(harness.store.users(), owner.id)?.twoFactor);
  await setChild(false);

  harness.beforeNextUpdate(() => setChild(true));
  const passwordRefused = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie: issued,
    body: { currentPassword: "current-secret", newPassword: "new-secret", code: nextCode(secret, step) },
  });
  assert.equal(passwordRefused.status, 403);
  assert.equal(await keyOf(passwordRefused), "err.notAllowed");
  assert.equal(findUserById(harness.store.users(), owner.id)?.secret, currentSecret);
  await setChild(false);

  harness.beforeNextUpdate(() => setChild(true));
  const pinRefused = await api(harness.base, "/api/auth/pin", {
    method: "PATCH", cookie: issued, body: { currentPassword: "current-secret", pin: "1234" },
  });
  assert.equal(pinRefused.status, 403);
  assert.equal(await keyOf(pinRefused), "err.notAllowed");
  assert.equal(findUserById(harness.store.users(), owner.id)?.pinHash, undefined);
});

test("turning the factor off never leaves an account that opens with nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret" });
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, Date.now() + 60_000, "sid-unlock")}`;
  const setup = await api(harness.base, "/api/auth/two-factor/setup", { method: "POST", cookie, body: { currentPassword: "current-secret" } });
  const { secret } = await setup.json() as { secret: string };
  const enabled = await api(harness.base, "/api/auth/two-factor/enable", { method: "POST", cookie, body: { code: currentCode(secret) } });
  const { recoveryCodes } = await enabled.json() as { recoveryCodes: string[] };
  const issued = `${SESSION_COOKIE}=${parseCookies(enabled.headers.get("set-cookie") ?? "")[SESSION_COOKIE]}`;
  // A hand-edited state: the factor and "none" together.
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === owner.id ? { ...user, unlock: "none" as const } : user);
  });
  const off = await api(harness.base, "/api/auth/two-factor", {
    method: "DELETE", cookie: issued, body: { currentPassword: "current-secret", recoveryCode: recoveryCodes[0] },
  });
  assert.equal(off.status, 204);
  assert.equal(findUserById(harness.store.users(), owner.id)!.unlock, "password");
});

test("turning the factor on keeps a sign-in that was not remembered a browser-session cookie", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret" });
  const expiresAt = Date.now() + 6 * 60 * 60 * 1000;
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, expiresAt, "sid-short", false)}`;
  const setup = await api(harness.base, "/api/auth/two-factor/setup", { method: "POST", cookie, body: { currentPassword: "current-secret" } });
  const { secret } = await setup.json() as { secret: string };
  const enabled = await api(harness.base, "/api/auth/two-factor/enable", { method: "POST", cookie, body: { code: currentCode(secret) } });
  assert.equal(enabled.status, 200);
  const header = enabled.headers.get("set-cookie") ?? "";
  assert.doesNotMatch(header, /Max-Age/i, "a cookie that was not remembered must not become a 30-day one");
  const token = parseCookies(header)[SESSION_COOKIE];
  const info = readSession(findUserById(harness.store.users(), owner.id)!.secret, token);
  assert.equal(info?.expiresAt, expiresAt);
  assert.equal(info?.remember, false);
});

test("turning the factor on keeps a remembered sign-in's expiry", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { role: "user", password: "current-secret" });
  const expiresAt = Date.now() + 10 * 24 * 60 * 60 * 1000;
  const cookie = `${SESSION_COOKIE}=${createSession(owner.secret, owner.id, expiresAt, "sid-long", true)}`;
  const setup = await api(harness.base, "/api/auth/two-factor/setup", { method: "POST", cookie, body: { currentPassword: "current-secret" } });
  const { secret } = await setup.json() as { secret: string };
  const enabled = await api(harness.base, "/api/auth/two-factor/enable", { method: "POST", cookie, body: { code: currentCode(secret) } });
  const header = enabled.headers.get("set-cookie") ?? "";
  const maxAge = Number(/Max-Age=(\d+)/i.exec(header)?.[1]);
  assert.ok(maxAge > 9 * 24 * 60 * 60 && maxAge <= 10 * 24 * 60 * 60, `Max-Age ${maxAge}`);
});

test("a throttled sign-in on both routes logs the wait but no name or address", async (t) => {
  // Frozen before mount: LoginThrottle keeps a reference to Date.now from its construction, and
  // the one-second lock must not run out between the sixth failure and the two refused requests.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
  const audit: AuditCapture = { records: [] };
  const harness = await mount(undefined, { audit });
  t.after(harness.close);
  await initLogger(harness.dir);
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG));
  await seedUser(harness.store, { password: "current-secret" });
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await api(harness.base, "/api/auth/login", {
      method: "POST", body: { username: "owner", password: "wrong" }, ip: "10.93.0.1",
    });
    assert.equal(response.status, 401);
  }
  const password = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret" }, ip: "10.93.0.1",
  });
  const code = await api(harness.base, "/api/auth/login/code", {
    method: "POST", body: { challenge: "anything", code: "000000" }, ip: "10.93.0.1",
  });
  for (const response of [password, code]) {
    assert.equal(response.status, 429);
    assert.equal(await keyOf(response), "err.tooManyAttempts");
    assert.equal(response.headers.get("retry-after"), "1");
  }
  await flushLog();
  const lines = (await readLog({ level: "WARN", search: "Sign-in refused after repeated failures" }))
    .split("\n").filter((line) => line.includes("Sign-in refused"));
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.match(line, /"waitSeconds":\d+/);
    assert.match(line, /"outcome":"throttled"/);
    assert.doesNotMatch(line, /owner|10\.93\.0\.1|"username"|"from"/);
  }
});

const realAuthHarness = async (
  t: TestContext,
  options: { state?: unknown; now?: { value: number }; wrap?(database: AppDatabase): AppDatabase } = {},
): Promise<Harness> => {
  const now = options.now ?? { value: Date.parse("2026-11-30T12:00:00.000Z") };
  const harness = await mount(options.state, {
    database: {
      now: () => now.value,
      ...(options.wrap ? { wrap: options.wrap } : {}),
    },
  });
  t.after(harness.close);
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(DEFAULT_CLIENT_ADDRESS_CONFIG));
  await harness.policy!.exclusive(async () => undefined);
  return harness;
};

const tableCount = async (database: AppDatabase, table: string, where = "", params: Parameters<AppDatabase["get"]>[1] = []) =>
  (await database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`, params))?.count ?? 0;

const advancePastSignInThrottle = (t: { mock: { timers: { tick(milliseconds: number): void } } }) => {
  t.mock.timers.tick(16 * 60_000);
};

test("twenty wrong passwords ban their source before a correct login", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00.000Z") });
  const harness = await realAuthHarness(t);
  await seedUser(harness.store, { password: "right-password" });
  const source = "203.0.113.5";
  for (let attempt = 0; attempt < 20; attempt += 1) {
    advancePastSignInThrottle(t);
    const response = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: `missing-${attempt}`, password: "wrong-password" },
      ip: source,
    });
    assert.equal(response.status, 401, `attempt ${attempt + 1}`);
  }

  const banned = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password" },
    ip: source,
  });
  assert.equal(banned.status, 429);
  const body = await banned.json() as { messageKey: string; retryAfterSeconds: number; vars: { seconds: number } };
  assert.equal(body.messageKey, "err.signInBanned");
  assert.equal(body.retryAfterSeconds, 86_400);
  assert.equal(body.vars.seconds, body.retryAfterSeconds);
  assert.equal(banned.headers.get("retry-after"), String(body.retryAfterSeconds));
  assert.equal(banned.headers.get("set-cookie"), null);

  const elsewhere = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password" },
    ip: "203.0.113.6",
  });
  assert.equal(elsewhere.status, 200);
});

test("a permanent manual ban has no Retry-After", async (t) => {
  const harness = await realAuthHarness(t);
  await seedUser(harness.store, { password: "right-password" });
  await harness.policy!.addBan({
    range: "203.0.113.7/32",
    duration: "permanent",
    reason: "manual",
    actor: { id: "admin", address: { resolved: true, address: "198.51.100.1" } },
  });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password" },
    ip: "203.0.113.7",
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), null);
  assert.deepEqual(await response.json(), {
    error: "Sign-in from this address is blocked.",
    messageKey: "err.signInBannedPermanent",
    permanent: true,
  });
});

test("account and unknown-name locks answer exactly like a wrong password", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00.000Z") });
  const harness = await realAuthHarness(t);
  const owner = await seedUser(harness.store, { password: "right-password" });
  const ownerSources = ["198.51.100.10", "198.51.100.11", "198.51.100.12"];
  for (let attempt = 0; attempt < 30; attempt += 1) {
    advancePastSignInThrottle(t);
    const response = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "owner", password: "wrong-password" },
      ip: ownerSources[Math.floor(attempt / 10)]!,
    });
    assert.equal(response.status, 401);
  }

  const locked = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password" },
    ip: "198.51.100.13",
  });
  assert.equal(locked.status, 401);
  assert.equal(await keyOf(locked.clone()), "err.badCredentials");
  assert.equal(locked.headers.get("set-cookie"), null);
  const lockedBody = await locked.json();
  assert.deepEqual(lockedBody, { error: "Wrong username or password.", messageKey: "err.badCredentials" });

  const before = await tableCount(harness.database!, "sign_in_lock_failures", "WHERE lock_key = ?", [`account:${owner.id}`]);
  const again = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password" },
    ip: "198.51.100.14",
  });
  assert.equal(again.status, 401);
  assert.deepEqual(await again.json(), lockedBody);
  assert.equal(
    await tableCount(harness.database!, "sign_in_lock_failures", "WHERE lock_key = ?", [`account:${owner.id}`]),
    before,
  );

  const unknownSources = ["203.0.113.110", "203.0.113.111", "203.0.113.112"];
  for (let attempt = 0; attempt < 30; attempt += 1) {
    advancePastSignInThrottle(t);
    const response = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "missing", password: "right-password" },
      ip: unknownSources[Math.floor(attempt / 10)]!,
    });
    assert.equal(response.status, 401);
  }
  assert.equal(await tableCount(harness.database!, "sign_in_locks", "WHERE lock_key LIKE 'name:%'"), 1);
  const unknown = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "missing", password: "right-password" },
    ip: "203.0.113.113",
  });
  assert.equal(unknown.status, 401);
  assert.deepEqual(await unknown.json(), lockedBody);
});

test("a locked account is slowed by the in-memory throttle exactly like a wrong password", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00.000Z") });
  const harness = await realAuthHarness(t);
  const owner = await seedUser(harness.store, { password: "right-password" });
  await seedUser(harness.store, { username: "other", password: "other-password" });
  await harness.database!.run(
    "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
    [`account:${owner.id}`, Date.now(), Date.now() + 15 * 60_000],
  );
  const statuses = async (username: string, password: string, ip: string) => {
    const seen: number[] = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      const response = await api(harness.base, "/api/auth/login", { method: "POST", body: { username, password }, ip });
      seen.push(response.status);
      await response.body?.cancel();
    }
    return seen;
  };
  const locked = await statuses("owner", "right-password", "198.51.100.40");
  const wrong = await statuses("other", "wrong-password", "198.51.100.41");
  assert.deepEqual(locked, wrong);
  assert.ok(locked.includes(429), "the throttle answers at some point");
});

test("a wrong password writes one attempt and one source failure in one batch", async (t) => {
  const batches: Statement[][] = [];
  const harness = await realAuthHarness(t, {
    wrap: (database) => new Proxy(database, {
      get(target, property) {
        if (property === "batch") {
          return (statements: Statement[]) => {
            batches.push(statements);
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  await seedUser(harness.store, { password: "right-password" });
  batches.length = 0;
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "wrong-password" },
    ip: "203.0.113.8",
  });
  assert.equal(response.status, 401);
  const failureBatches = batches.filter((statements) =>
    statements.some((statement) => statement.sql.includes("INTO sign_in_attempts") && statement.params?.[2] === "password_failed"));
  assert.equal(failureBatches.length, 1);
  assert.equal(failureBatches[0]!.filter((statement) => statement.sql.includes("INTO sign_in_attempts")).length, 1);
  assert.equal(failureBatches[0]!.filter((statement) => statement.sql.includes("INTO sign_in_source_failures")).length, 1);
  assert.equal(await tableCount(harness.database!, "sign_in_attempts", "WHERE outcome = 'password_failed' AND source = ?", ["203.0.113.8"]), 1);
  assert.equal(await tableCount(harness.database!, "sign_in_source_failures", "WHERE source = ?", ["203.0.113.8"]), 1);
});

test("password sign-in stores the cleaned device name on success and failure", async (t) => {
  const harness = await realAuthHarness(t);
  await seedUser(harness.store, { password: "right-password" });

  const failed = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "wrong-password", deviceName: "  Work \t laptop  " },
    ip: "203.0.113.8",
  });
  assert.equal(failed.status, 401);
  const signedIn = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password", deviceName: "Living room TV" },
    ip: "203.0.113.8",
  });
  assert.equal(signedIn.status, 200);
  assert.deepEqual(
    await harness.database!.all("SELECT outcome, device_name FROM sign_in_attempts ORDER BY outcome"),
    [
      { outcome: "password_failed", device_name: "Work laptop" },
      { outcome: "success", device_name: "Living room TV" },
    ],
  );
});

test("a ban refusal adds no policy counters and increments hourly throttled", async (t) => {
  const harness = await realAuthHarness(t);
  await seedUser(harness.store, { password: "right-password" });
  await harness.policy!.addBan({
    range: "203.0.113.9/32",
    duration: "hour",
    reason: "manual",
    actor: { id: "admin", address: { resolved: true, address: "198.51.100.2" } },
  });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password" },
    ip: "203.0.113.9",
  });
  assert.equal(response.status, 429);
  assert.equal(await tableCount(harness.database!, "sign_in_source_failures"), 0);
  assert.equal(await tableCount(harness.database!, "sign_in_lock_failures"), 0);
  assert.equal(await tableCount(harness.database!, "sign_in_hourly", "WHERE outcome = 'throttled'"), 1);
});

test("a failed strict success write answers 503 without a cookie", async (t) => {
  const harness = await realAuthHarness(t, {
    wrap: (database) => new Proxy(database, {
      get(target, property) {
        if (property === "batch") {
          return (statements: Statement[]) => {
            if (statements.some((statement) =>
              statement.sql.includes("INTO sign_in_attempts") && statement.params?.[2] === "success")) {
              return Promise.reject(new StorageError("sql", "injected success failure"));
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  const owner = await seedUser(harness.store, { password: "right-password" });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password" },
    ip: "203.0.113.10",
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "Sign-in is temporarily unavailable. Try again later.",
    messageKey: "err.signInUnavailable",
  });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(harness.store.deviceAccounts(), {});
  assert.equal(Object.keys(findUserById(harness.store.users(), owner.id)?.revoked ?? {}).length, 1);
});

test("a policy failure after handoff keeps an existing entry and revokes only the issued slot", async (t) => {
  const harness = await realAuthHarness(t, {
    wrap: (database) => new Proxy(database, {
      get(target, property) {
        if (property === "batch") {
          return (statements: Statement[]) => {
            if (statements.some((statement) =>
              statement.sql.includes("INTO sign_in_attempts") && statement.params?.[2] === "success")) {
              return Promise.reject(new StorageError("sql", "injected success failure"));
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  const owner = await seedUser(harness.store, { password: "right-password" });
  const expiresAt = Date.now() + 60_000;
  const device = await seedDevice(harness.store, "known-device", {
    active: { userId: owner.id, sid: "prior-slot", expiresAt, remember: true },
    entries: { [owner.id]: deviceEntry(owner) },
  });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    cookie: device.cookie,
    body: { username: "owner", password: "right-password", remember: true },
    ip: "203.0.113.11",
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("set-cookie"), null);
  const live = findUserById(harness.store.users(), owner.id)!;
  assert.ok(live.revoked?.["prior-slot"]);
  assert.equal(Object.keys(live.revoked ?? {}).length, 2);
  const record = harness.store.deviceAccounts()["known-device"]!;
  assert.equal(record.active, undefined);
  assert.ok(record.entries[owner.id]);
  assert.equal(matchCredential(record, device.secret, Date.now()), "current");
});

test("a policy failure after handoff leaves an expired entry expired and a child latch set", async (t) => {
  const harness = await realAuthHarness(t, {
    wrap: (database) => new Proxy(database, {
      get(target, property) {
        if (property === "batch") {
          return (statements: Statement[]) => {
            if (statements.some((statement) =>
              statement.sql.includes("INTO sign_in_attempts") && statement.params?.[2] === "success")) {
              return Promise.reject(new StorageError("sql", "injected success failure"));
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  const owner = await seedUser(harness.store, { password: "right-password" });
  const expired = { ...deviceEntry(owner, Date.now() - 60_000), legacy: true as const };
  const device = await seedDevice(harness.store, "known-device", {
    childLatch: true,
    entries: { [owner.id]: expired },
  });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    cookie: device.cookie,
    body: { username: "owner", password: "right-password", remember: true },
    ip: "203.0.113.12",
  });
  assert.equal(response.status, 503);
  const record = harness.store.deviceAccounts()["known-device"]!;
  assert.equal(record.active, undefined);
  // The failed sign-in renewed nothing: entering the account still takes its password.
  assert.deepEqual(record.entries[owner.id], expired);
  assert.equal(record.childLatch, true);
});

test("the ban check inside the section decides when a ban lands after the pre-check", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00.000Z") });
  let watch = false;
  let precheckResolve!: () => void;
  const precheck = new Promise<void>((resolve) => { precheckResolve = resolve; });
  const harness = await realAuthHarness(t, {
    wrap: (database) => new Proxy(database, {
      get(target, property) {
        if (property === "all") {
          return (sql: string, params?: Parameters<AppDatabase["all"]>[1]) => {
            if (watch && sql.includes("sign_in_bans")) {
              watch = false;
              precheckResolve();
            }
            return target.all(sql, params);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  await seedUser(harness.store, { password: "right-password" });
  watch = true;
  const login = api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "right-password" },
    ip: "203.0.113.90",
  });
  // The pre-check has read the (empty) ban table; the password is still being verified, so this
  // section queues before the login's final one and the ban it writes must be seen there.
  await precheck;
  await harness.policy!.exclusive(async () => {
    await harness.database!.run(
      "INSERT INTO sign_in_bans (id, kind, family, network, prefix, started_at, expires_at) VALUES ('late', 'manual', 4, '203.0.113.0', 24, ?, NULL)",
      [Date.now()],
    );
  });
  const response = await login;
  assert.equal(response.status, 429);
  assert.equal(await keyOf(response.clone()), "err.signInBannedPermanent");
  assert.equal(response.headers.get("set-cookie"), null);
});

test("concurrent successful logins wait for the twentieth failure's ban decision", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00.000Z") });
  let blockFailures = false;
  let reachedResolve!: () => void;
  const reached = new Promise<void>((resolve) => { reachedResolve = resolve; });
  let releaseResolve!: () => void;
  const released = new Promise<void>((resolve) => { releaseResolve = resolve; });
  const harness = await realAuthHarness(t, {
    wrap: (database) => new Proxy(database, {
      get(target, property) {
        if (property === "batch") {
          return async (statements: Statement[]) => {
            if (blockFailures && statements.some((statement) => statement.sql.includes("INTO sign_in_source_failures"))) {
              blockFailures = false;
              reachedResolve();
              await released;
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  await seedUser(harness.store, { id: "usr_00000001", username: "owner", password: "right-password" });
  await seedUser(harness.store, { id: "usr_00000002", username: "other", password: "other-password", secret: "other-secret" });
  const source = "203.0.113.11";
  for (let attempt = 0; attempt < 19; attempt += 1) {
    advancePastSignInThrottle(t);
    const response = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: `missing-${attempt}`, password: "wrong" },
      ip: source,
    });
    assert.equal(response.status, 401);
  }
  advancePastSignInThrottle(t);
  blockFailures = true;
  const lastFailure = api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "missing-last", password: "wrong" },
    ip: source,
  });
  await reached;
  const correct = [
    api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "owner", password: "right-password" },
      ip: source,
    }),
    api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "other", password: "other-password" },
      ip: source,
    }),
  ];
  await new Promise<void>((resolve) => setImmediate(resolve));
  releaseResolve();
  assert.equal((await lastFailure).status, 401);
  const answers = await Promise.all(correct);
  assert.deepEqual(answers.map((response) => response.status), [429, 429]);
  assert.ok(answers.every((response) => response.headers.get("set-cookie") === null));
});

test("a wrong code records one factor failure and an expired challenge records none", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00.000Z") });
  const secret = "JBSWY3DPEHPK3PXP";
  const harness = await realAuthHarness(t);
  const owner = await seedUser(harness.store, {
    password: "right-password",
    twoFactor: factorRecord(secret, -1),
  });
  const source = "203.0.113.50";
  const challenge = await startCodeSignIn(harness, "right-password", source);
  const wrong = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge, code: wrongCodeFor(secret, -1) },
    ip: source,
  });
  assert.equal(wrong.status, 401);
  assert.equal(await keyOf(wrong), "err.badCode");
  assert.equal(await tableCount(harness.database!, "sign_in_attempts", "WHERE outcome = 'factor_failed'"), 1);
  assert.equal(
    await tableCount(harness.database!, "sign_in_lock_failures", "WHERE lock_key = ?", [`account:${owner.id}`]),
    1,
  );

  const expiredChallenge = await startCodeSignIn(harness, "right-password", source);
  const attempts = await tableCount(harness.database!, "sign_in_attempts");
  const failures = await tableCount(harness.database!, "sign_in_lock_failures");
  t.mock.timers.tick(6 * 60_000);
  const expired = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge: expiredChallenge, code: nextCode(secret, -1) },
    ip: source,
  });
  assert.equal(expired.status, 401);
  assert.equal(await keyOf(expired), "err.challengeExpired");
  assert.equal(await tableCount(harness.database!, "sign_in_attempts"), attempts);
  assert.equal(await tableCount(harness.database!, "sign_in_lock_failures"), failures);
});

test("a locked account rejects the right code without consuming its challenge", async (t) => {
  const secret = "JBSWY3DPEHPK3PXP";
  const harness = await realAuthHarness(t);
  const owner = await seedUser(harness.store, {
    password: "right-password",
    twoFactor: factorRecord(secret, -1),
  });
  const challenge = await startCodeSignIn(harness, "right-password", "203.0.113.51");
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await harness.policy!.recordFailure({
      address: { resolved: true, address: `198.51.100.${20 + Math.floor(attempt / 10)}` },
      key: { kind: "account", id: owner.id },
    });
  }
  assert.equal(await harness.policy!.isLocked({ kind: "account", id: owner.id }), true);
  const code = nextCode(secret, -1);
  const locked = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge, code },
    ip: "203.0.113.52",
  });
  assert.equal(locked.status, 401);
  assert.equal(await keyOf(locked), "err.badCode");
  assert.equal(locked.headers.get("set-cookie"), null);

  await harness.policy!.unlock(owner.id, "admin");
  const delivered = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge, code },
    ip: "203.0.113.52",
  });
  assert.equal(delivered.status, 200);
  assert.ok(delivered.headers.get("set-cookie"));
});

test("a lock spends the challenge like wrong codes do, so it cannot be told apart", async (t) => {
  const secret = "JBSWY3DPEHPK3PXP";
  const harness = await realAuthHarness(t);
  const owner = await seedUser(harness.store, {
    password: "right-password",
    twoFactor: factorRecord(secret, -1),
  });
  const challenge = await startCodeSignIn(harness, "right-password", "203.0.113.59");
  await harness.database!.run(
    "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
    [`account:${owner.id}`, Date.now(), Date.now() + 15 * 60_000],
  );
  const keys: Array<string | undefined> = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    // A fresh address each time keeps the in-memory throttle out of the picture.
    const response = await api(harness.base, "/api/auth/login/code", {
      method: "POST",
      body: { challenge, code: nextCode(secret, -1) },
      ip: `203.0.113.${60 + attempt}`,
    });
    keys.push(await keyOf(response));
  }
  assert.deepEqual(keys, [...Array<string>(5).fill("err.badCode"), "err.challengeExpired"]);
});

test("login/code refuses a banned source before reading a challenge", async (t) => {
  const harness = await realAuthHarness(t);
  await seedUser(harness.store, { password: "right-password" });
  await harness.policy!.addBan({
    range: "203.0.113.53/32",
    duration: "hour",
    reason: "manual",
    actor: { id: "admin", address: { resolved: true, address: "198.51.100.30" } },
  });
  const response = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge: "not-a-challenge", code: "000000" },
    ip: "203.0.113.53",
  });
  assert.equal(response.status, 429);
  assert.equal(await keyOf(response), "err.signInBanned");
  assert.equal(response.headers.get("set-cookie"), null);
});

test("a persistent ban takes precedence over an active sign-in throttle on both routes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
  const harness = await realAuthHarness(t);
  const ip = "203.0.113.31";
  const post = (path: string) => api(harness.base, path, {
    method: "POST", ip, body: { username: "missing", password: "wrong" },
  });
  for (let i = 0; i < 6; i++) assert.equal((await post("/api/auth/login")).status, 401);
  assert.equal(await keyOf(await post("/api/auth/login")), "err.tooManyAttempts");
  const actor = { id: "admin", address: { resolved: true, address: "198.51.100.30" } } as const;
  for (const duration of ["hour", "permanent"] as const) {
    await harness.policy!.addBan({ range: ip, duration, reason: "manual", actor });
    for (const path of ["/api/auth/login", "/api/auth/login/code"]) {
      const response = await post(path);
      assert.equal(response.status, 429);
      assert.equal(await keyOf(response), duration === "hour" ? "err.signInBanned" : "err.signInBannedPermanent");
      assert.equal(response.headers.get("retry-after"), duration === "hour" ? "3600" : null);
    }
  }
  assert.equal(await tableCount(harness.database!, "sign_in_source_failures"), 6);
  assert.equal((await harness.database!.get<{ n: number }>(
    "SELECT SUM(count) AS n FROM sign_in_hourly WHERE outcome = 'throttled'",
  ))?.n, 5);
});

for (const locked of [false, true]) {
  test(`an expired challenge at the deciding lock check is counted only as expired (locked=${locked})`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
    let advanceAtLockCheck = false;
    const harness = await realAuthHarness(t, {
      wrap: (database) => new Proxy(database, {
        get(target, property) {
          if (property === "get") return (sql: string, params?: Parameters<AppDatabase["get"]>[1]) => {
            if (advanceAtLockCheck && sql.includes("FROM sign_in_locks")) {
              advanceAtLockCheck = false;
              t.mock.timers.tick(6 * 60_000);
            }
            return target.get(sql, params);
          };
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    });
    const owner = await seedUser(harness.store, { password: "right-password", twoFactor: factorRecord("JBSWY3DPEHPK3PXP", -1) });
    const ip = "203.0.113.57";
    const challenge = await startCodeSignIn(harness, "right-password", ip);
    if (locked) await harness.database!.run(
      "INSERT INTO sign_in_locks (lock_key, started_at, until) VALUES (?, ?, ?)",
      [`account:${owner.id}`, Date.now(), Date.now() + 15 * 60_000],
    );
    advanceAtLockCheck = true;
    const response = await api(harness.base, "/api/auth/login/code", {
      method: "POST", ip, body: { challenge, code: "invalid" },
    });
    assert.equal(response.status, 401);
    assert.equal(await keyOf(response), "err.challengeExpired");
    assert.equal(await tableCount(harness.database!, "sign_in_lock_failures"), 0);
    assert.equal(await tableCount(harness.database!, "sign_in_source_failures"), 0);
    assert.deepEqual(await harness.database!.all(
      "SELECT outcome, count FROM sign_in_hourly WHERE outcome <> 'factor_required'",
    ), [{ outcome: "challenge_expired", count: 1 }]);
  });
}

test("a successful code sign-in completes one issuance and clears its marker", async (t) => {
  const secret = "JBSWY3DPEHPK3PXP";
  const harness = await realAuthHarness(t);
  await seedUser(harness.store, {
    password: "right-password",
    twoFactor: factorRecord(secret, -1),
  });
  const challenge = await startCodeSignIn(harness, "right-password", "203.0.113.70");
  const response = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge, code: nextCode(secret, -1) },
    ip: "203.0.113.70",
  });

  assert.equal(response.status, 200);
  assert.ok(response.headers.get("set-cookie"));
  assert.deepEqual(harness.store.pendingSignIns(), []);
  assert.equal(await tableCount(harness.database!, "sign_in_attempts", "WHERE outcome = 'success'"), 1);
  const success = await harness.database!.get<{ id: string; at: number }>(
    "SELECT id, at FROM sign_in_attempts WHERE outcome = 'success'",
  );
  assert.deepEqual(
    await harness.database!.get("SELECT id, completed_at FROM sign_in_issuances"),
    { id: success?.id, completed_at: success?.at },
  );
});

test("code sign-in stores the device name on success and failure", async (t) => {
  const secret = "JBSWY3DPEHPK3PXP";
  const harness = await realAuthHarness(t);
  await seedUser(harness.store, {
    password: "right-password",
    twoFactor: factorRecord(secret, -1),
  });

  const failedChallenge = await startCodeSignIn(harness, "right-password", "203.0.113.72");
  const failed = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge: failedChallenge, code: wrongCodeFor(secret, -1), deviceName: "Work laptop" },
    ip: "203.0.113.72",
  });
  assert.equal(failed.status, 401);

  const successChallenge = await startCodeSignIn(harness, "right-password", "203.0.113.72");
  const signedIn = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge: successChallenge, code: nextCode(secret, -1), deviceName: "Living room TV" },
    ip: "203.0.113.72",
  });
  assert.equal(signedIn.status, 200);
  assert.deepEqual(
    await harness.database!.all(
      "SELECT outcome, device_name FROM sign_in_attempts WHERE outcome IN ('factor_failed', 'success') ORDER BY outcome",
    ),
    [
      { outcome: "factor_failed", device_name: "Work laptop" },
      { outcome: "success", device_name: "Living room TV" },
    ],
  );
});

test("a failed issuance batch keeps a durable marker and spends the factor", async (t) => {
  const secret = "JBSWY3DPEHPK3PXP";
  const harness = await realAuthHarness(t, {
    wrap: (database) => new Proxy(database, {
      get(target, property) {
        if (property === "batch") {
          return (statements: Statement[]) => statements.some((statement) =>
            statement.sql.includes("INTO sign_in_issuances"))
            ? Promise.reject(new StorageError("sql", "injected issuance failure"))
            : target.batch(statements);
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  const owner = await seedUser(harness.store, {
    password: "right-password",
    twoFactor: factorRecord(secret, -1),
  });
  const challenge = await startCodeSignIn(harness, "right-password", "203.0.113.71");
  const response = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge, code: nextCode(secret, -1) },
    ip: "203.0.113.71",
  });

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(harness.store.deviceAccounts(), {});
  assert.equal(Object.keys(findUserById(harness.store.users(), owner.id)?.revoked ?? {}).length, 1);
  assert.equal(await tableCount(harness.database!, "sign_in_attempts", "WHERE outcome = 'success'"), 0);
  assert.equal(await tableCount(harness.database!, "sign_in_issuances"), 0);

  const reopened = new Store(harness.dir, harness.dir);
  await reopened.load();
  const [marker] = reopened.pendingSignIns();
  assert.ok(marker);
  assert.equal(marker.userId, owner.id);
  assert.equal(marker.source, "203.0.113.71");
  assert.ok(findUserById(reopened.users(), owner.id)?.twoFactor?.apps[0]?.lastStep !== -1);
});

test("a marker-clearing state failure leaves the completed session valid and logs a warning", async (t) => {
  const secret = "JBSWY3DPEHPK3PXP";
  const harness = await realAuthHarness(t);
  await initLogger(harness.dir);
  await seedUser(harness.store, {
    password: "right-password",
    twoFactor: factorRecord(secret, -1),
  });
  const challenge = await startCodeSignIn(harness, "right-password", "203.0.113.72");
  harness.beforeNextUpdate(async () => {
    harness.beforeNextUpdate(async () => {
      throw new Error("injected marker clear failure");
    });
  });
  const response = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge, code: nextCode(secret, -1) },
    ip: "203.0.113.72",
  });

  assert.equal(response.status, 200);
  assert.ok(response.headers.get("set-cookie"));
  assert.equal(harness.store.pendingSignIns().length, 1);
  assert.equal(await tableCount(harness.database!, "sign_in_issuances"), 1);
  await flushLog();
  const warning = await readLog({ level: "WARN", search: "A completed sign-in marker could not be cleared" });
  assert.match(warning, /A completed sign-in marker could not be cleared/);
});

for (const outcome of ["rejected", "unreadable receipt", "lost acknowledgement"] as const) {
  test(`the last recovery code is spent exactly once across restart after ${outcome}`, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "recovery-retry-"));
    let restarted: Harness | undefined;
    t.after(async () => {
      await restarted?.close();
      await rm(dir, { recursive: true, force: true });
    });
    const first = await mount(undefined, { dataDir: dir, database: {
      now: Date.now,
      wrap: (database) => new Proxy(database, {
        get(target, property) {
          if (property === "batch") return async (statements: Statement[]) => {
            if (statements.some(({ sql }) => sql.includes("INSERT INTO sign_in_issuances"))) {
              if (outcome === "lost acknowledgement") await target.batch(statements);
              throw new StorageError("sql", "injected issuance failure");
            }
            return target.batch(statements);
          };
          if (property === "get" && outcome === "unreadable receipt") return (sql: string, params?: Parameters<AppDatabase["get"]>[1]) => {
            if (sql.includes("FROM sign_in_issuances")) throw new StorageError("sql", "receipt unavailable");
            return target.get(sql, params);
          };
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    } });
    const recoveryCode = "1234-5678-90AB";
    const password = "right-password";
    const signIn = async (harness: Harness) => {
      const ip = "203.0.113.78";
      const challenge = await startCodeSignIn(harness, password, ip);
      return api(harness.base, "/api/auth/login/code", { method: "POST", ip, body: { challenge, recoveryCode } });
    };
    try {
      await seedUser(first.store, { password, twoFactor: factorRecord("JBSWY3DPEHPK3PXP", -1, [hashRecoveryCode(recoveryCode)]) });
      const response = await signIn(first);
      assert.equal(response.status, outcome === "lost acknowledgement" ? 200 : 503);
      assert.equal(response.headers.has("set-cookie"), outcome === "lost acknowledgement");
      assert.equal(first.store.pendingSignIns().length, outcome === "unreadable receipt" ? 1 : 0);
    } finally {
      await first.close();
    }

    restarted = await mount(undefined, { dataDir: dir, database: true });
    assert.deepEqual(restarted.store.pendingSignIns(), []);
    if (outcome !== "lost acknowledgement") {
      assert.equal(await tableCount(restarted.database!, "sign_in_attempts", "WHERE outcome = 'success'"), 0);
      const accepted = await signIn(restarted);
      assert.equal(accepted.status, 200);
      assert.ok(accepted.headers.get("set-cookie"));
    }
    assert.equal(await keyOf(await signIn(restarted)), "err.badCode");
    assert.equal(await tableCount(restarted.database!, "sign_in_attempts", "WHERE outcome = 'success'"), 1);
  });
}

test("a JSON-only sign-in leaves no pending issuance for a later SQLite installation", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "json-signin-"));
  let sqlite: Harness | undefined;
  t.after(async () => {
    await sqlite?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const harness = await mount(undefined, { dataDir: dir });
  try {
    const secret = "JBSWY3DPEHPK3PXP";
    await seedUser(harness.store, { twoFactor: factorRecord(secret, -1) });
    const challenge = await startCodeSignIn(harness, "current-secret", "203.0.113.12");
    harness.beforeNextUpdate(async () => {
      harness.beforeNextUpdate(async () => { throw new Error("unexpected second state write"); });
    });
    const response = await api(harness.base, "/api/auth/login/code", {
      method: "POST", ip: "203.0.113.12", body: { challenge, code: nextCode(secret, -1) },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(harness.store.pendingSignIns(), []);
  } finally {
    await harness.close();
  }
  sqlite = await mount(undefined, { dataDir: dir, database: true });
  assert.equal(await tableCount(sqlite.database!, "sign_in_attempts"), 0);
});

test("POST /api/auth/logout with no session and no device only clears the cookie", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/auth/logout", { method: "POST", body: {} });
  assert.equal(response.status, 204);
  assert.match(String(response.headers.get("set-cookie")), /stremio_offline_session=;/);
});

test("password sign-in hands off on a known device and revokes its previous slot", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const expiresAt = Date.now() + 60_000;
  const previousToken = createSession(owner.secret, owner.id, expiresAt, "old-slot", true, expiresAt, "known-device");
  const device = await seedDevice(harness.store, "known-device", {
    active: { userId: owner.id, sid: "old-slot", expiresAt, remember: true },
    entries: { [owner.id]: deviceEntry(owner) },
  });

  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    cookie: device.cookie,
    body: { username: "owner", password: "current-secret", remember: true },
  });
  assert.equal(response.status, 200);
  assert.equal(cookieNamed(response, DEVICE_COOKIE), "", "a known device is not issued another credential");
  const token = parseCookies(cookieNamed(response, SESSION_COOKIE))[SESSION_COOKIE];
  const session = readSession(owner.secret, token);
  assert.ok(session);
  assert.equal(session.device, "known-device");

  const record = harness.store.deviceAccounts()["known-device"]!;
  assert.equal(record.active?.sid, session.sid);
  assert.equal(record.active?.remember, true);
  assert.equal(record.entries[owner.id]?.secretTag, deviceSecretTag(owner.secret));
  assert.ok(findUserById(harness.store.users(), owner.id)?.revoked?.["old-slot"]);
  assert.deepEqual(harness.stopped, ["old-slot"]);
  assert.equal((await api(harness.base, "/api/auth/me", {
    cookie: `${SESSION_COOKIE}=${previousToken}`,
  })).status, 401, "the replaced session no longer verifies");
});

test("an unknown device gets its first pending credential with the sign-in answer", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "current-secret", remember: true },
  });
  assert.equal(response.status, 200);
  const sessionToken = parseCookies(cookieNamed(response, SESSION_COOKIE))[SESSION_COOKIE];
  const session = readSession(owner.secret, sessionToken);
  assert.ok(session);
  const deviceHeader = cookieNamed(response, DEVICE_COOKIE);
  assert.match(deviceHeader, /Max-Age=34560000/);
  const presented = parseDeviceCookie(parseCookies(deviceHeader)[DEVICE_COOKIE]);
  assert.ok(presented);
  assert.equal(presented.key, session.device);
  const record = harness.store.deviceAccounts()[presented.key]!;
  assert.equal(record.credential, undefined);
  assert.equal(matchCredential(record, presented.secret, Date.now()), "pending");
  assert.equal(record.active?.sid, session.sid);
  assert.equal(record.entries[owner.id]?.secretTag, deviceSecretTag(owner.secret));
});

test("a one-off sign-in leaves no entry when another account replaces it on the device", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "owner-secret" });
  const other = await seedUser(harness.store, {
    id: "usr_00000002", username: "other", password: "other-password", secret: "other-secret",
  });
  const first = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "current-secret", remember: false },
  });
  assert.equal(first.status, 200);
  const deviceHeader = cookieNamed(first, DEVICE_COOKIE);
  const deviceValue = parseCookies(deviceHeader)[DEVICE_COOKIE];
  const firstSession = readSession(owner.secret, parseCookies(cookieNamed(first, SESSION_COOKIE))[SESSION_COOKIE])!;
  const key = deviceKeyOf(firstSession);
  assert.equal(harness.store.deviceAccounts()[key]?.entries[owner.id], undefined);
  assert.equal(harness.store.deviceAccounts()[key]?.active?.remember, false);

  const second = await api(harness.base, "/api/auth/login", {
    method: "POST",
    cookie: `${DEVICE_COOKIE}=${deviceValue}`,
    body: { username: "other", password: "other-password", remember: true },
  });
  assert.equal(second.status, 200);
  const record = harness.store.deviceAccounts()[key]!;
  assert.equal(record.entries[owner.id], undefined);
  assert.equal(record.entries[other.id]?.secretTag, deviceSecretTag(other.secret));
});

test("the device limit is checked before the password and an existing entry can still sign in", async (t) => {
  const passwordChecks = { count: 0 };
  const harness = await mount(undefined, { passwordChecks });
  t.after(harness.close);
  const passwordHash = await hashPassword("limit-password");
  const users: UserRecord[] = Array.from({ length: 11 }, (_, index) => ({
    id: `usr_000001${index.toString(16).padStart(2, "0")}`,
    username: `user-${index}`,
    passwordHash,
    secret: `secret-${index}`,
    role: "user",
    createdAt: "2026-01-01T00:00:00.000Z",
    permissions: { downloadToLibrary: true, downloadToDevice: true },
    permissionsVersion: 0,
  }));
  await harness.store.update((state) => { state.users = users; });
  const device = await seedDevice(harness.store, "full-device", {
    entries: Object.fromEntries(users.slice(0, 10).map((user) => [user.id, deviceEntry(user)])),
  });

  const refused = await api(harness.base, "/api/auth/login", {
    method: "POST",
    cookie: device.cookie,
    body: { username: users[10]!.username, password: "wrong-password", remember: true },
  });
  assert.equal(refused.status, 409);
  assert.equal(await keyOf(refused), "err.tooManyAccounts");
  assert.equal(passwordChecks.count, 0, "no scrypt round runs at the limit");
  assert.equal(refused.headers.get("set-cookie"), null);

  const existing = await api(harness.base, "/api/auth/login", {
    method: "POST",
    cookie: device.cookie,
    body: { username: users[0]!.username, password: "limit-password", remember: true },
  });
  assert.equal(existing.status, 200);
  assert.equal(passwordChecks.count, 1, "a remembered account bypasses the limit check");
});

test("a password changed between verification and the write issues no session", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  harness.beforeNextUpdate(async () => {
    const replacement = await hashPassword("changed-password");
    await harness.store.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === owner.id
        ? { ...user, passwordHash: replacement }
        : user);
    });
  });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "current-secret", remember: true },
  });
  assert.equal(response.status, 401);
  assert.equal(await keyOf(response), "err.badCredentials");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(harness.store.deviceAccounts(), {});
  assert.equal(findUserById(harness.store.users(), owner.id)?.lastSeenAt, undefined);
});

test("a two-step challenge keeps its device key and refuses completion from another device", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const totpSecret = "JBSWY3DPEHPK3PXP";
  const owner = await seedUser(harness.store, {
    password: "current-secret",
    twoFactor: factorRecord(totpSecret, totpCounter(Date.now()) - 2),
  });
  const first = await seedDevice(harness.store, "first-device");
  const second = await seedDevice(harness.store, "second-device");

  const password = await api(harness.base, "/api/auth/login", {
    method: "POST",
    cookie: first.cookie,
    body: { username: "owner", password: "current-secret", remember: true },
  });
  assert.equal(password.status, 401);
  const { challenge } = await password.json() as { challenge: string };

  const wrongDevice = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    cookie: second.cookie,
    body: { challenge, code: currentCode(totpSecret) },
  });
  assert.equal(wrongDevice.status, 401);
  assert.equal(await keyOf(wrongDevice), "err.challengeExpired");
  assert.equal(wrongDevice.headers.get("set-cookie"), null);
  assert.deepEqual(harness.store.deviceAccounts()["second-device"]?.entries, {});

  const completed = await api(harness.base, "/api/auth/login/code", {
    method: "POST",
    body: { challenge, code: currentCode(totpSecret) },
  });
  assert.equal(completed.status, 200);
  const token = parseCookies(cookieNamed(completed, SESSION_COOKIE))[SESSION_COOKIE];
  const session = readSession(owner.secret, token);
  assert.ok(session);
  assert.equal(session.device, "first-device");
  assert.equal(harness.store.deviceAccounts()["first-device"]?.active?.sid, session.sid);
  assert.equal(harness.store.deviceAccounts()["first-device"]?.entries[owner.id]?.secretTag, deviceSecretTag(owner.secret));
});

test("two-step completion requires the starting device credential to still match", async (t) => {
  for (const change of ["changed", "missing"] as const) {
    const harness = await mount();
    t.after(harness.close);
    const totpSecret = "JBSWY3DPEHPK3PXP";
    await seedUser(harness.store, {
      password: "current-secret",
      twoFactor: factorRecord(totpSecret, totpCounter(Date.now()) - 2),
    });
    const device = await seedDevice(harness.store, "code-device");
    const password = await api(harness.base, "/api/auth/login", {
      method: "POST",
      cookie: device.cookie,
      body: { username: "owner", password: "current-secret", remember: true },
    });
    assert.equal(password.status, 401);
    const { challenge } = await password.json() as { challenge: string };
    harness.beforeNextUpdate(async () => {
      await harness.store.update((state) => {
        if (change === "missing") delete state.deviceAccounts!["code-device"];
        else state.deviceAccounts!["code-device"]!.credential = hashDeviceSecret("different-device-secret");
      });
    });
    const completed = await api(harness.base, "/api/auth/login/code", {
      method: "POST",
      body: { challenge, code: currentCode(totpSecret) },
    });
    assert.equal(completed.status, 401, change);
    assert.equal(await keyOf(completed), "err.challengeExpired", change);
    assert.equal(completed.headers.get("set-cookie"), null, change);
    const record = harness.store.deviceAccounts()["code-device"];
    if (change === "missing") assert.equal(record, undefined);
    else {
      assert.equal(record?.active, undefined);
      assert.deepEqual(record?.entries, {});
    }
  }
});

test("password change reissues this device's session and keeps its entry usable", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const expiresAt = Date.now() + 60_000;
  const oldToken = createSession(owner.secret, owner.id, expiresAt, "old-session", true, expiresAt, "work-device");
  const device = await seedDevice(harness.store, "work-device", {
    active: { userId: owner.id, sid: "old-session", expiresAt, remember: true },
    entries: { [owner.id]: deviceEntry(owner) },
  });
  const response = await api(harness.base, "/api/auth/password", {
    method: "PATCH",
    cookie: `${SESSION_COOKIE}=${oldToken}; ${device.cookie}`,
    body: { currentPassword: "current-secret", newPassword: "a-strong-new-password-42" },
  });
  assert.equal(response.status, 200);
  const nextToken = parseCookies(cookieNamed(response, SESSION_COOKIE))[SESSION_COOKIE];
  const updated = findUserById(harness.store.users(), owner.id)!;
  const next = readSession(updated.secret, nextToken);
  assert.ok(next);
  assert.notEqual(next.sid, "old-session");
  assert.equal(next.device, "work-device");
  const record = harness.store.deviceAccounts()["work-device"]!;
  assert.equal(record.active?.sid, next.sid);
  assert.equal(record.entries[owner.id]?.secretTag, deviceSecretTag(updated.secret));
  assert.equal((await api(harness.base, "/api/auth/me", {
    cookie: `${SESSION_COOKIE}=${nextToken}; ${device.cookie}`,
  })).status, 200);
});

test("two-factor enable and removal reissue this device's slot and retag its entry", async (t) => {
  for (const enabled of [false, true]) {
    const harness = await mount();
    t.after(harness.close);
    const totpSecret = "JBSWY3DPEHPK3PXP";
    const owner = await seedUser(harness.store, {
      password: "current-secret",
      ...(enabled ? { twoFactor: factorRecord(totpSecret, totpCounter(Date.now()) - 2) } : {}),
    });
    const expiresAt = Date.now() + 60_000;
    const oldToken = createSession(owner.secret, owner.id, expiresAt, "old-session", true, expiresAt, "factor-device");
    const device = await seedDevice(harness.store, "factor-device", {
      active: { userId: owner.id, sid: "old-session", expiresAt, remember: true },
      entries: { [owner.id]: deviceEntry(owner) },
    });
    const cookie = `${SESSION_COOKIE}=${oldToken}; ${device.cookie}`;
    let setupSecret = totpSecret;
    if (!enabled) {
      const setup = await api(harness.base, "/api/auth/two-factor/setup", {
        method: "POST", cookie, body: { currentPassword: "current-secret" },
      });
      assert.equal(setup.status, 200);
      setupSecret = (await setup.json() as { secret: string }).secret;
    }
    const response = enabled
      ? await api(harness.base, "/api/auth/two-factor", {
        method: "DELETE",
        cookie,
        body: { currentPassword: "current-secret", code: currentCode(totpSecret) },
      })
      : await api(harness.base, "/api/auth/two-factor/enable", {
        method: "POST",
        cookie,
        body: { code: currentCode(setupSecret) },
      });
    assert.equal(response.status, enabled ? 204 : 200);
    const nextToken = parseCookies(cookieNamed(response, SESSION_COOKIE))[SESSION_COOKIE];
    const updated = findUserById(harness.store.users(), owner.id)!;
    const next = readSession(updated.secret, nextToken);
    assert.ok(next);
    assert.notEqual(next.sid, "old-session");
    const record = harness.store.deviceAccounts()["factor-device"]!;
    assert.equal(record.active?.sid, next.sid);
    assert.equal(record.entries[owner.id]?.secretTag, deviceSecretTag(updated.secret));
  }
});

test("signing out everywhere removes this device's entry and clears its slot", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const expiresAt = Date.now() + 60_000;
  const token = createSession(owner.secret, owner.id, expiresAt, "logout-slot", true, expiresAt, "logout-device");
  const device = await seedDevice(harness.store, "logout-device", {
    active: { userId: owner.id, sid: "logout-slot", expiresAt, remember: true },
    entries: { [owner.id]: deviceEntry(owner) },
  });
  const response = await api(harness.base, "/api/auth/logout", {
    method: "POST",
    cookie: `${SESSION_COOKIE}=${token}; ${device.cookie}`,
    body: { everywhere: true },
  });
  assert.equal(response.status, 204);
  assert.equal(harness.store.deviceAccounts()["logout-device"], undefined);
  assert.match(cookieNamed(response, DEVICE_COOKIE), /Max-Age=0/);
  assert.equal((await api(harness.base, "/api/auth/me", {
    cookie: `${SESSION_COOKIE}=${token}`,
  })).status, 401);
});

test("signing out everywhere removes the account from every device and keeps other accounts", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const owner = await seedUser(harness.store, { password: "current-secret", secret: "owner-secret" });
  const other = await seedUser(harness.store, {
    id: "usr_00000002", username: "other", password: "other-secret", secret: "other-secret",
  });
  const expiresAt = Date.now() + 60_000;
  const currentSecret = "current-device-secret";
  await harness.store.update((state) => {
    state.deviceAccounts = {
      "logout-device": {
        credential: hashDeviceSecret(currentSecret),
        description: "This device",
        active: { userId: owner.id, sid: "logout-slot", expiresAt, remember: true },
        entries: { [owner.id]: deviceEntry(owner) },
      },
      "shared-device": {
        description: "Shared TV",
        active: { userId: owner.id, sid: "shared-slot", expiresAt, remember: true },
        entries: {
          [owner.id]: deviceEntry(owner),
          [other.id]: deviceEntry(other),
        },
      },
      "one-off-device": {
        description: "One-off",
        active: { userId: owner.id, sid: "one-off-slot", expiresAt, remember: false },
        entries: {},
      },
      "other-device": {
        description: "Other account's device",
        active: { userId: other.id, sid: "other-slot", expiresAt, remember: true },
        entries: { [other.id]: deviceEntry(other) },
      },
    };
  });
  const token = createSession(owner.secret, owner.id, expiresAt, "logout-slot", true, expiresAt, "logout-device");
  const response = await api(harness.base, "/api/auth/logout", {
    method: "POST",
    cookie: `${SESSION_COOKIE}=${token}; ${DEVICE_COOKIE}=${deviceCookieValue("logout-device", currentSecret)}`,
    body: { everywhere: true },
  });
  assert.equal(response.status, 204);
  const devices = harness.store.deviceAccounts();
  assert.equal(devices["logout-device"], undefined);
  assert.equal(devices["one-off-device"], undefined);
  assert.equal(devices["shared-device"]?.active, undefined);
  assert.equal(devices["shared-device"]?.entries[owner.id], undefined);
  assert.ok(devices["shared-device"]?.entries[other.id]);
  assert.equal(devices["other-device"]?.active?.sid, "other-slot");
  assert.ok(devices["other-device"]?.entries[other.id]);
  assert.match(cookieNamed(response, DEVICE_COOKIE), /Max-Age=0/);
});

test("signing out everywhere re-checks the account before cleaning devices", async (t) => {
  for (const change of ["secret", "revoked"] as const) {
    const harness = await mount();
    t.after(harness.close);
    const owner = await seedUser(harness.store, { password: "current-secret", secret: "owner-secret" });
    const expiresAt = Date.now() + 60_000;
    const token = createSession(owner.secret, owner.id, expiresAt, "sid-recheck", true, expiresAt, "recheck-device");
    const device = await seedDevice(harness.store, "recheck-device", {
      active: { userId: owner.id, sid: "sid-recheck", expiresAt, remember: true },
      entries: { [owner.id]: deviceEntry(owner) },
    });
    harness.beforeNextUpdate(async () => {
      await harness.store.update((state) => {
        state.users = (state.users ?? []).map((user) => user.id !== owner.id ? user : change === "secret"
          ? { ...user, secret: "rotated-secret" }
          : { ...user, revoked: { ...(user.revoked ?? {}), "sid-recheck": expiresAt } });
      });
    });
    const response = await api(harness.base, "/api/auth/logout", {
      method: "POST",
      cookie: `${SESSION_COOKIE}=${token}; ${device.cookie}`,
      body: { everywhere: true },
    });
    assert.equal(response.status, 401, change);
    assert.equal(await keyOf(response), "err.notSignedIn", change);
    assert.equal(response.headers.get("set-cookie"), null, change);
    const record = harness.store.deviceAccounts()["recheck-device"]!;
    assert.equal(record.active?.sid, "sid-recheck", change);
    assert.ok(record.entries[owner.id], change);
  }
});

test("restricted-mode sign-in issues a session without a device record or credential", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  process.env.RESTRICTED_MODE = "1";
  t.after(() => { delete process.env.RESTRICTED_MODE; });
  const owner = await seedUser(harness.store, { password: "current-secret" });
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST",
    body: { username: "owner", password: "current-secret", remember: true },
  });
  assert.equal(response.status, 200);
  assert.equal(cookieNamed(response, DEVICE_COOKIE), "");
  const token = parseCookies(cookieNamed(response, SESSION_COOKIE))[SESSION_COOKIE];
  assert.equal(readSession(owner.secret, token)?.userId, owner.id);
  assert.deepEqual(harness.store.deviceAccounts(), {});
});
