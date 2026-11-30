import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { createSession, parseCookies, readSession, SESSION_COOKIE, sessionUserId, type SessionInfo } from "../auth.js";
import { messageKeyOf } from "../errors.js";
import { NotificationStore } from "../notifications/store.js";
import { defaultPrefs } from "../notifications/types.js";
import { roleMiddleware } from "../roles.js";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
import { defaultInstanceSettings, Store, type State } from "../store.js";
import { emptyUserData, findUserById, newUserPermissions, type UserRecord } from "../users.js";
import type { RouteContext } from "./context.js";
import { registerNotificationRoutes } from "./notifications.js";

const ADMIN = "usr_00000001";
const USER = "usr_00000002";
const CHILD = "usr_00000003";

const account = (id: string, role: UserRecord["role"], overrides: Partial<UserRecord> = {}): UserRecord => ({
  id,
  username: id,
  passwordHash: "unused",
  secret: `secret-${id}`,
  role,
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
  ...overrides,
});

const counted = (database: AppDatabase): { database: AppDatabase; writes: () => number } => {
  let writes = 0;
  const proxy = new Proxy(database, {
    get(target, property) {
      if (property === "run") {
        return (...args: Parameters<AppDatabase["run"]>) => {
          writes += 1;
          return target.run(...args);
        };
      }
      if (property === "batch") {
        return (...args: Parameters<AppDatabase["batch"]>) => {
          writes += 1;
          return target.batch(...args);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { database: proxy, writes: () => writes };
};

interface Harness {
  base: string;
  store: Store;
  notifications: NotificationStore;
  writes(): number;
  close(): Promise<void>;
}

async function mount(users: UserRecord[], available = true): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-notifications-"));
  const state: State = {
    schemaVersion: 3,
    addons: [],
    settings: defaultInstanceSettings(),
    defaultsInstalled: true,
    users,
    userData: Object.fromEntries(users.map((user) => [user.id, emptyUserData()])),
    libraries: [],
    mediaConnections: [],
    remoteLibraries: [],
  };
  await writeFile(path.join(dir, "state.json"), JSON.stringify(state));
  const store = new Store(dir, dir);
  await store.load();

  const raw = available ? await openAppDatabase({ dataDir: dir }) : undefined;
  if (raw) {
    await raw.run(
      "INSERT INTO notification_destinations (id, owner, kind, detail, disabled_reason, created_at) VALUES ('dest-1', ?, 'ntfy', 'titles', NULL, ?)",
      [USER, "2026-01-01T00:00:00.000Z"],
    );
  }
  const wrapped = raw ? counted(raw) : { database: undefined, writes: () => 0 };
  const notifications = new NotificationStore({
    database: wrapped.database,
    users: () => store.users(),
    now: () => Date.parse("2026-11-30T12:00:00.000Z"),
    timeZone: () => "UTC",
  });
  await notifications.load();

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
  const ctx: RouteContext = {
    store,
    needsSetup: () => false,
    currentSession,
    currentUser,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
  };

  const app = express();
  app.use(express.json());
  app.use("/api", roleMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const user = currentUser(req);
      return user ? { child: Boolean(user.child), catalogue: Boolean(user.catalogue) } : undefined;
    },
  }));
  registerNotificationRoutes(app, { ...ctx, notifications });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({
      error: error instanceof Error ? error.message : String(error),
      messageKey: messageKeyOf(error),
    });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    store,
    notifications,
    writes: wrapped.writes,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (raw) await raw.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const cookieFor = (user: UserRecord, sid: string) =>
  createSession(user.secret, user.id, Date.now() + 120_000, sid);

interface RequestOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  fetchSite?: string;
  contentType?: string;
  rawBody?: string;
}

const api = (base: string, pathname: string, options: RequestOptions = {}) => fetch(`${base}${pathname}`, {
  method: options.method ?? "GET",
  headers: {
    ...(options.body !== undefined || options.rawBody !== undefined
      ? { "content-type": options.contentType ?? "application/json" }
      : {}),
    ...(options.cookie ? { cookie: `${SESSION_COOKIE}=${options.cookie}` } : {}),
    ...(options.fetchSite ? { "sec-fetch-site": options.fetchSite } : {}),
  },
  body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
});

const keyOf = async (response: Response) =>
  ((await response.json()) as { messageKey?: string }).messageKey;

test("GET returns defaults, destinations, admin state and private caching", async (t) => {
  const user = account(USER, "user");
  const admin = account(ADMIN, "admin");
  const harness = await mount([admin, user]);
  t.after(harness.close);

  const response = await api(harness.base, "/api/notifications/settings", {
    cookie: cookieFor(user, "sid-user"),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), {
    available: true,
    prefs: defaultPrefs(false),
    destinations: [{
      id: "dest-1",
      kind: "ntfy",
      detail: "titles",
      disabledReason: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    }],
    admin: false,
  });

  const adminResponse = await api(harness.base, "/api/notifications/settings", {
    cookie: cookieFor(admin, "sid-admin"),
  });
  assert.equal(adminResponse.status, 200);
  assert.deepEqual(((await adminResponse.json()) as { prefs: unknown }).prefs, defaultPrefs(true));
});

test("PATCH merges changes and answers the saved preferences", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/notifications/settings", {
    method: "PATCH",
    cookie: cookieFor(user, "sid-patch"),
    body: {
      events: { "download.completed": true, "queue.finished": true },
      allAccounts: false,
      quiet: { from: "22:00", to: "07:00" },
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json() as {
    prefs: ReturnType<typeof defaultPrefs>;
    available: boolean;
    admin: boolean;
  };
  assert.equal(body.available, true);
  assert.equal(body.admin, false);
  assert.equal(body.prefs.events["download.completed"], true);
  assert.equal(body.prefs.events["queue.finished"], true);
  assert.deepEqual(body.prefs.quiet, { from: "22:00", to: "07:00" });
  assert.deepEqual(harness.notifications.prefsFor(USER), body.prefs);
  assert.equal(harness.writes(), 1);
});

test("PATCH writes releaseSince when default-on releases start with no preferences row", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/notifications/settings", {
    method: "PATCH",
    cookie: cookieFor(user, "sid-unchanged"),
    body: { events: { "episode.released": true }, allAccounts: false },
  });
  assert.equal(response.status, 200);
  assert.equal(harness.writes(), 1);
  assert.ok(harness.notifications.releaseSince(USER));
});

test("ordinary accounts cannot enable administrator-only settings", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user]);
  t.after(harness.close);
  const cookie = cookieFor(user, "sid-refused");
  for (const body of [
    { allAccounts: true },
    { events: { "queue.halted": true } },
    { events: { "queue.resumed": true } },
  ]) {
    const response = await api(harness.base, "/api/notifications/settings", {
      method: "PATCH",
      cookie,
      body,
    });
    assert.equal(response.status, 403, JSON.stringify(body));
    assert.equal(await keyOf(response), "err.notAllowed");
  }
});

test("PATCH refuses unknown kinds, non-booleans and malformed quiet hours", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user]);
  t.after(harness.close);
  const cookie = cookieFor(user, "sid-invalid");
  for (const body of [
    { events: { unknown: true } },
    { events: { "episode.released": "yes" } },
    { allAccounts: "no" },
    { quiet: { from: "24:00", to: "07:00" } },
    { quiet: { from: "22:00", to: "22:00" } },
    { quiet: "22:00" },
    [],
    null,
  ]) {
    const response = await api(harness.base, "/api/notifications/settings", {
      method: "PATCH",
      cookie,
      body,
    });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(await keyOf(response), "err.invalidRequest");
  }
});

test("PATCH accepts only same-origin requests when the browser supplies Fetch Metadata", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user]);
  t.after(harness.close);
  const cookie = cookieFor(user, "sid-origin");
  for (const fetchSite of ["cross-site", "same-site"]) {
    const response = await api(harness.base, "/api/notifications/settings", {
      method: "PATCH",
      cookie,
      body: {},
      fetchSite,
    });
    assert.equal(response.status, 403, fetchSite);
    assert.equal(await keyOf(response), "err.notAllowed");
  }
  for (const fetchSite of [undefined, "same-origin"]) {
    const response = await api(harness.base, "/api/notifications/settings", {
      method: "PATCH",
      cookie,
      body: {},
      fetchSite,
    });
    assert.equal(response.status, 200, fetchSite);
  }
});

test("PATCH requires a JSON content type", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/notifications/settings", {
    method: "PATCH",
    cookie: cookieFor(user, "sid-json"),
    rawBody: "{}",
    contentType: "text/plain",
  });
  assert.equal(response.status, 415);
  assert.equal(await keyOf(response), "err.invalidRequest");
});

test("child accounts are refused both routes with or without catalogue browsing", async (t) => {
  const child = account(CHILD, "user", { child: true });
  const harness = await mount([child]);
  t.after(harness.close);
  for (const catalogue of [false, true]) {
    harness.store.users()[0]!.catalogue = catalogue;
    const cookie = cookieFor(child, `sid-child-${catalogue}`);
    for (const [method, body] of [["GET", undefined], ["PATCH", {}]] as const) {
      const response = await api(harness.base, "/api/notifications/settings", { method, cookie, body });
      assert.equal(response.status, 403, `${method} catalogue=${catalogue}`);
      assert.equal(await keyOf(response), "err.notAllowed");
    }
  }
});

test("JSON storage reports notifications unavailable", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user], false);
  t.after(harness.close);
  const cookie = cookieFor(user, "sid-unavailable");

  const response = await api(harness.base, "/api/notifications/settings", { cookie });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    available: false,
    prefs: defaultPrefs(false),
    destinations: [],
    admin: false,
  });

  const patch = await api(harness.base, "/api/notifications/settings", {
    method: "PATCH",
    cookie,
    body: {},
  });
  assert.equal(patch.status, 409);
  assert.equal(await keyOf(patch), "err.notificationsUnavailable");
});

test("both handlers refuse a request without a user", async (t) => {
  const harness = await mount([account(USER, "user")]);
  t.after(harness.close);
  const get = await api(harness.base, "/api/notifications/settings");
  assert.equal(get.status, 401);
  assert.equal(await keyOf(get), "err.notSignedIn");
  const patch = await api(harness.base, "/api/notifications/settings", { method: "PATCH", body: {} });
  assert.equal(patch.status, 401);
  assert.equal(await keyOf(patch), "err.notSignedIn");
});
