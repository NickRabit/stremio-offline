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
import type { OutgoingMessage, TransportResult } from "../notifications/sender.js";
import { NotificationStore, type DestinationRow, type NtfyChannel } from "../notifications/store.js";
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
  sent: Array<{ destination: DestinationRow; message: OutgoingMessage }>;
  setTransportResult(result: TransportResult): void;
  setLanguage(language: string): void;
  writes(): number;
  close(): Promise<void>;
}

interface MountOptions {
  destinations?: Array<{
    id: string;
    owner: string;
    kind?: string;
    detail?: "titles" | "plain";
    topic?: string | null;
    disabledReason?: string | null;
  }>;
  ntfy?: Partial<NtfyChannel>;
}

async function mount(users: UserRecord[], available = true, options: MountOptions = {}): Promise<Harness> {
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
    for (const destination of options.destinations ?? []) {
      await raw.run(
        "INSERT INTO notification_destinations (id, owner, kind, detail, topic, disabled_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          destination.id,
          destination.owner,
          destination.kind ?? "ntfy",
          destination.detail ?? "titles",
          destination.topic ?? null,
          destination.disabledReason ?? null,
          "2026-01-01T00:00:00.000Z",
        ],
      );
    }
  }
  const wrapped = raw ? counted(raw) : { database: undefined, writes: () => 0 };
  const notifications = new NotificationStore({
    database: wrapped.database,
    users: () => store.users(),
    now: () => Date.parse("2026-11-30T12:00:00.000Z"),
    timeZone: () => "UTC",
  });
  await notifications.load();
  await notifications.saveNtfyChannel(options.ntfy ?? {});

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
  const sent: Harness["sent"] = [];
  let transportResult: TransportResult = { ok: true };
  let language = "en";
  registerNotificationRoutes(app, {
    ...ctx,
    notifications,
    transports: {
      ntfy: {
        async send(destination, message) {
          sent.push({ destination, message });
          return transportResult;
        },
      },
    },
    language: () => language,
  });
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
    sent,
    setTransportResult(result) {
      transportResult = result;
    },
    setLanguage(value) {
      language = value;
    },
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
  const harness = await mount([admin, user], true, {
    destinations: [{ id: "dest-1", owner: USER, topic: "abcdefghijklmnopqrstuvwxyz" }],
    ntfy: { enabled: true, server: "https://ntfy.example" },
  });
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
      topic: "abcdefghijklmnopqrstuvwxyz",
      disabledReason: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      subscribeUrl: "https://ntfy.example/abcdefghijklmnopqrstuvwxyz",
    }],
    channels: { ntfy: true },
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
    { events: { "security.signInBan": true } },
    { events: { "security.signInBurst": true } },
    { events: { "security.newAdminAddress": true } },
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

test("administrators switch each sign-in alert independently", async (t) => {
  const admin = account(ADMIN, "admin");
  const harness = await mount([admin]);
  t.after(harness.close);
  const cookie = cookieFor(admin, "sid-sign-in-alerts");
  const kinds = [
    "security.signInBan",
    "security.signInBurst",
    "security.newAdminAddress",
  ] as const;
  for (const kind of kinds) {
    const response = await api(harness.base, "/api/notifications/settings", {
      method: "PATCH",
      cookie,
      body: { events: { [kind]: false } },
    });
    assert.equal(response.status, 200, kind);
    const body = await response.json() as { prefs: ReturnType<typeof defaultPrefs> };
    assert.equal(body.prefs.events[kind], false, kind);
    for (const other of kinds) {
      if (other !== kind) assert.equal(body.prefs.events[other], harness.notifications.prefsFor(ADMIN).events[other], other);
    }
  }
});

test("security alerts cannot be switched off", async (t) => {
  const admin = account(ADMIN, "admin");
  const harness = await mount([admin]);
  t.after(harness.close);
  const cookie = cookieFor(admin, "sid-security-prefs");
  for (const kind of [
    "security.admins",
    "security.twoFactorWeakened",
    "security.adminSignIn",
    "security.passwordEnvReset",
  ]) {
    const response = await api(harness.base, "/api/notifications/settings", {
      method: "PATCH",
      cookie,
      body: { events: { [kind]: false } },
    });
    assert.equal(response.status, 403, kind);
    assert.equal(await keyOf(response), "err.notAllowed", kind);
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
    channels: { ntfy: false },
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

test("administrators configure ntfy without receiving its token", async (t) => {
  const admin = account(ADMIN, "admin");
  const harness = await mount([admin]);
  t.after(harness.close);
  const cookie = cookieFor(admin, "sid-admin-config");

  const initial = await api(harness.base, "/api/notifications/admin", { cookie });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), {
    available: true,
    ntfy: { enabled: false, server: "", allowLan: false, tokenSet: false },
  });

  const saved = await api(harness.base, "/api/notifications/admin", {
    method: "PATCH",
    cookie,
    body: {
      ntfy: {
        enabled: true,
        server: "https://ntfy.example///",
        allowLan: true,
        token: "  secret-token  ",
      },
    },
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.deepEqual(savedBody, {
    available: true,
    ntfy: { enabled: true, server: "https://ntfy.example", allowLan: true, tokenSet: true },
  });
  assert.ok(!JSON.stringify(savedBody).includes("secret-token"));
  assert.deepEqual(harness.notifications.ntfyChannel(), {
    enabled: true,
    server: "https://ntfy.example",
    allowLan: true,
    token: "secret-token",
  });

  const cleared = await api(harness.base, "/api/notifications/admin", {
    method: "PATCH",
    cookie,
    body: { ntfy: { token: "", expectedOrigin: "https://ntfy.example" } },
  });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json() as { ntfy: { tokenSet: boolean } }).ntfy.tokenSet, false);
});

test("the administrator route validates server and token fields", async (t) => {
  const admin = account(ADMIN, "admin");
  const harness = await mount([admin]);
  t.after(harness.close);
  const cookie = cookieFor(admin, "sid-admin-invalid");
  for (const ntfy of [
    { server: "ftp://ntfy.example" },
    { server: "https://user:password@ntfy.example" },
    { server: "https://ntfy.example?topic=secret" },
    { server: "https://ntfy.example#secret" },
    { server: `https://ntfy.example/${"x".repeat(300)}` },
    { enabled: "yes" },
    { allowLan: "yes" },
    { token: "x".repeat(201) },
    { token: 42 },
  ]) {
    const response = await api(harness.base, "/api/notifications/admin", {
      method: "PATCH",
      cookie,
      body: { ntfy },
    });
    assert.equal(response.status, 400, JSON.stringify(ntfy));
    assert.equal(
      await keyOf(response),
      ntfy.server === undefined ? "err.invalidRequest" : "err.ntfyServerInvalid",
      JSON.stringify(ntfy),
    );
  }

  const crossSite = await api(harness.base, "/api/notifications/admin", {
    method: "PATCH",
    cookie,
    body: { ntfy: { enabled: true } },
    fetchSite: "cross-site",
  });
  assert.equal(crossSite.status, 403);
  assert.equal(await keyOf(crossSite), "err.notAllowed");
});

test("ordinary accounts cannot read or change administrator channel settings", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user]);
  t.after(harness.close);
  const cookie = cookieFor(user, "sid-admin-refused");
  for (const [method, body] of [["GET", undefined], ["PATCH", { ntfy: { enabled: true } }]] as const) {
    const response = await api(harness.base, "/api/notifications/admin", { method, cookie, body });
    assert.equal(response.status, 403, method);
    assert.equal(await keyOf(response), "err.notAllowed");
  }
});

test("account ntfy creation is unavailable when the channel is off and creates a server topic when on", async (t) => {
  const user = account(USER, "user");
  const off = await mount([user]);
  t.after(off.close);
  const cookie = cookieFor(user, "sid-ntfy-off");
  const refused = await api(off.base, "/api/notifications/ntfy", { method: "POST", cookie, body: {} });
  assert.equal(refused.status, 409);
  assert.equal(await keyOf(refused), "err.notificationChannelOff");

  const on = await mount([user], true, { ntfy: { enabled: true, server: "https://ntfy.example" } });
  t.after(on.close);
  const created = await api(on.base, "/api/notifications/ntfy", {
    method: "POST",
    cookie: cookieFor(user, "sid-ntfy-on"),
    body: { topic: "client-topic-is-ignored" },
  });
  assert.equal(created.status, 200);
  const body = await created.json() as {
    destinations: Array<{ topic: string; subscribeUrl: string }>;
    channels: { ntfy: boolean };
  };
  assert.equal(body.channels.ntfy, true);
  assert.equal(body.destinations.length, 1);
  assert.equal(body.destinations[0]!.topic.length, 26);
  assert.notEqual(body.destinations[0]!.topic, "client-topic-is-ignored");
  assert.equal(body.destinations[0]!.subscribeUrl, `https://ntfy.example/${body.destinations[0]!.topic}`);
});

test("destination detail, removal and tests are scoped to the owner", async (t) => {
  const user = account(USER, "user");
  const other = account("usr_00000009", "user");
  const harness = await mount([user, other], true, {
    destinations: [{ id: "dest-1", owner: USER, topic: "abcdefghijklmnopqrstuvwxyz" }],
    ntfy: { enabled: true, server: "https://ntfy.example" },
  });
  t.after(harness.close);
  const otherCookie = cookieFor(other, "sid-other-destination");
  for (const [method, path, body] of [
    ["PATCH", "/api/notifications/destinations/dest-1", { detail: "plain" }],
    ["DELETE", "/api/notifications/destinations/dest-1", {}],
    ["POST", "/api/notifications/destinations/dest-1/test", {}],
  ] as const) {
    const response = await api(harness.base, path, { method, cookie: otherCookie, body });
    assert.equal(response.status, 404, method);
    assert.equal(await keyOf(response), "err.itemNotFound");
  }

  const userCookie = cookieFor(user, "sid-user-destination");
  const invalid = await api(harness.base, "/api/notifications/destinations/dest-1", {
    method: "PATCH",
    cookie: userCookie,
    body: { detail: "full" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(await keyOf(invalid), "err.invalidRequest");

  const detail = await api(harness.base, "/api/notifications/destinations/dest-1", {
    method: "PATCH",
    cookie: userCookie,
    body: { detail: "plain" },
  });
  assert.equal(detail.status, 200);
  assert.equal((await detail.json() as { destinations: Array<{ detail: string }> }).destinations[0]!.detail, "plain");

  harness.setLanguage("cs");
  const tested = await api(harness.base, "/api/notifications/destinations/dest-1/test", {
    method: "POST",
    cookie: userCookie,
    body: {},
  });
  assert.equal(tested.status, 200);
  assert.deepEqual(await tested.json(), { ok: true });
  assert.deepEqual(harness.sent[0]!.message, {
    title: "Stremio Offline",
    body: "Toto je zkušební notifikace ze Stremio Offline.",
    kind: "queue.resumed",
    urgent: false,
    deliveryId: "test",
  });
  assert.equal(harness.sent[0]!.destination.owner, USER);

  const cooled = await api(harness.base, "/api/notifications/destinations/dest-1/test", {
    method: "POST",
    cookie: userCookie,
    body: {},
  });
  assert.equal(cooled.status, 429);
  assert.equal(await keyOf(cooled), "err.notificationTestCooldown");

  const removed = await api(harness.base, "/api/notifications/destinations/dest-1", {
    method: "DELETE",
    cookie: userCookie,
    body: {},
  });
  assert.equal(removed.status, 200);
  assert.deepEqual((await removed.json() as { destinations: unknown[] }).destinations, []);
});

test("a failed test answers 200 false and an unauthorized result disables the destination", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user], true, {
    destinations: [{ id: "dest-1", owner: USER, topic: "abcdefghijklmnopqrstuvwxyz" }],
    ntfy: { enabled: true, server: "https://ntfy.example" },
  });
  t.after(harness.close);
  harness.setTransportResult({ ok: false, retry: false, gone: "disable", reason: "unauthorized" });
  const cookie = cookieFor(user, "sid-test-gone");
  const response = await api(harness.base, "/api/notifications/destinations/dest-1/test", {
    method: "POST",
    cookie,
    body: {},
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: false });
  assert.equal(harness.notifications.ownedDestination(USER, "dest-1")?.disabledReason, "unauthorized");
});

test("new notification writes refuse children, cross-site requests and non-JSON bodies", async (t) => {
  const child = account(CHILD, "user", { child: true });
  const user = account(USER, "user");
  const harness = await mount([child, user], true, {
    destinations: [{ id: "dest-1", owner: USER, topic: "abcdefghijklmnopqrstuvwxyz" }],
    ntfy: { enabled: true, server: "https://ntfy.example" },
  });
  t.after(harness.close);
  const routes = [
    ["POST", "/api/notifications/ntfy", {}],
    ["PATCH", "/api/notifications/destinations/dest-1", { detail: "plain" }],
    ["DELETE", "/api/notifications/destinations/dest-1", {}],
    ["POST", "/api/notifications/destinations/dest-1/test", {}],
  ] as const;
  const childCookie = cookieFor(child, "sid-child-new-routes");
  for (const [method, path, body] of routes) {
    const response = await api(harness.base, path, { method, cookie: childCookie, body });
    assert.equal(response.status, 403, `${method} child`);
    assert.equal(await keyOf(response), "err.notAllowed");
  }

  const userCookie = cookieFor(user, "sid-cross-site-new-routes");
  for (const [method, path, body] of routes) {
    const response = await api(harness.base, path, { method, cookie: userCookie, body, fetchSite: "cross-site" });
    assert.equal(response.status, 403, `${method} cross-site`);
    assert.equal(await keyOf(response), "err.notAllowed");
  }

  const plain = await api(harness.base, "/api/notifications/destinations/dest-1", {
    method: "PATCH",
    cookie: userCookie,
    rawBody: "{\"detail\":\"plain\"}",
    contentType: "text/plain",
  });
  assert.equal(plain.status, 415);
  assert.equal(await keyOf(plain), "err.invalidRequest");
});

test("all notification reads keep the configured token out of account responses", async (t) => {
  const admin = account(ADMIN, "admin");
  const user = account(USER, "user");
  const token = "token-that-must-not-be-returned";
  const harness = await mount([admin, user], true, {
    destinations: [{ id: "dest-1", owner: USER, topic: "abcdefghijklmnopqrstuvwxyz" }],
    ntfy: { enabled: true, server: "https://ntfy.example", token },
  });
  t.after(harness.close);
  for (const [path, cookie] of [
    ["/api/notifications/settings", cookieFor(user, "sid-token-settings")],
    ["/api/notifications/admin", cookieFor(admin, "sid-token-admin")],
  ] as const) {
    const response = await api(harness.base, path, { cookie });
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.ok(!text.includes(token), path);
  }
});

test("notification mutations report unavailable SQLite storage", async (t) => {
  const user = account(USER, "user");
  const harness = await mount([user], false);
  t.after(harness.close);
  const cookie = cookieFor(user, "sid-mutations-unavailable");
  for (const [method, path, body] of [
    ["POST", "/api/notifications/ntfy", {}],
    ["PATCH", "/api/notifications/destinations/missing", { detail: "plain" }],
    ["DELETE", "/api/notifications/destinations/missing", {}],
    ["POST", "/api/notifications/destinations/missing/test", {}],
  ] as const) {
    const response = await api(harness.base, path, { method, cookie, body });
    assert.equal(response.status, 409, method);
    assert.equal(await keyOf(response), "err.notificationsUnavailable");
  }
});

test("a token saved in a tab that still shows an older server is refused and lands on no server", async (t) => {
  const admin = account(ADMIN, "admin");
  const harness = await mount([admin]);
  t.after(harness.close);
  const firstTab = cookieFor(admin, "sid-admin-tab-1");
  const secondTab = cookieFor(admin, "sid-admin-tab-2");
  const patch = (cookie: string, ntfy: Record<string, unknown>) =>
    api(harness.base, "/api/notifications/admin", { method: "PATCH", cookie, body: { ntfy } });

  assert.equal((await patch(firstTab, { enabled: true, server: "https://a.example", token: "token-a" })).status, 200);
  // The first tab now shows A. The second moves to B and gives B its own token.
  assert.equal((await patch(secondTab, { server: "https://b.example" })).status, 200);
  assert.equal(harness.notifications.ntfyChannel().token, "", "moving to B dropped A's token");
  assert.equal((await patch(secondTab, { token: "token-b", expectedOrigin: "https://b.example" })).status, 200);

  const stale = await patch(firstTab, { token: "token-for-a", expectedOrigin: "https://a.example" });
  assert.equal(stale.status, 409);
  assert.equal(await keyOf(stale), "err.ntfyServerChanged");
  assert.deepEqual(harness.notifications.ntfyChannel(), {
    enabled: true, server: "https://b.example", allowLan: false, token: "token-b",
  });

  const staleRemoval = await patch(firstTab, { token: "", expectedOrigin: "https://a.example" });
  assert.equal(staleRemoval.status, 409);
  assert.equal(harness.notifications.ntfyChannel().token, "token-b");

  const unbound = await patch(firstTab, { token: "token-without-origin" });
  assert.equal(unbound.status, 400);
  assert.equal(harness.notifications.ntfyChannel().token, "token-b");

  const together = await patch(firstTab, { server: "https://c.example", token: "token-c" });
  assert.equal(together.status, 200);
  assert.deepEqual(harness.notifications.ntfyChannel(), {
    enabled: true, server: "https://c.example", allowLan: false, token: "token-c",
  });
});
