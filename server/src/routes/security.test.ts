import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import {
  configureClientAddresses,
  installedClientAddressConfig,
} from "../client-address.js";
import { restrictedMiddleware } from "../restricted.js";
import { roleMiddleware } from "../roles.js";
import { SignInHistory } from "../sign-in-history.js";
import { SignInPolicy, type BanRule } from "../sign-in-policy.js";
import { openAppDatabase, StorageError, type AppDatabase, type Statement } from "../storage/app-database.js";
import { defaultInstanceSettings, Store } from "../store.js";
import { emptyUserData, newUserPermissions, type UserRecord } from "../users.js";
import type { RouteContext } from "./context.js";
import { registerSecurityRoutes } from "./security.js";

const ADMIN = "usr_00000001";
const USER = "usr_00000002";
const CHILD = "usr_00000003";

const account = (id: string, role: UserRecord["role"], child = false): UserRecord => ({
  id,
  username: id,
  passwordHash: "unused",
  secret: `secret-${id}`,
  role,
  ...(child ? { child: true } : {}),
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
});

interface Harness {
  base: string;
  history: SignInHistory;
  store: Store;
  database?: AppDatabase;
  policy?: SignInPolicy;
  close(): Promise<void>;
}

interface MountOptions {
  available?: boolean;
  restricted?: boolean;
  policy?: "attached" | "detached" | "missing";
  wrap?(database: AppDatabase): AppDatabase;
}

async function mount(options: MountOptions = {}): Promise<Harness> {
  const previousRestricted = process.env.RESTRICTED_MODE;
  const previousAddresses = installedClientAddressConfig();
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  if (options.restricted) process.env.RESTRICTED_MODE = "1";
  else delete process.env.RESTRICTED_MODE;

  const dir = await mkdtemp(path.join(tmpdir(), "routes-security-"));
  const users = [account(ADMIN, "admin"), account(USER, "user"), account(CHILD, "user", true)];
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: [],
    settings: defaultInstanceSettings(),
    defaultsInstalled: true,
    users,
    userData: Object.fromEntries(users.map((user) => [user.id, emptyUserData()])),
    libraries: [],
  }));
  const store = new Store(dir, dir);
  await store.load();
  const rawDatabase = options.available === false ? undefined : await openAppDatabase({ dataDir: dir });
  const database = rawDatabase && options.wrap ? options.wrap(rawDatabase) : rawDatabase;
  const history = new SignInHistory({ now: () => Date.now() });
  if (database) history.attachDatabase(database);
  const policy = options.policy === "missing" ? undefined : new SignInPolicy({
    now: () => Date.now(),
    trusted: () => installedClientAddressConfig().trusted,
  });
  if (database && policy && options.policy !== "detached") policy.attachDatabase(database);

  const currentUser = (req: express.Request): UserRecord | undefined =>
    store.users().find((user) => user.id === req.get("x-user"));
  const ctx: RouteContext = {
    store,
    signInHistory: history,
    ...(policy ? { signInPolicy: policy } : {}),
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser,
    currentDevice: () => undefined,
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
      return user ? { child: Boolean(user.child), catalogue: Boolean(user.child && user.catalogue) } : undefined;
    },
  }));
  app.use("/api", restrictedMiddleware({
    isOpen: () => false,
    isInternal: () => false,
  }));
  registerSecurityRoutes(app, ctx);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({
      error: error instanceof Error ? error.message : String(error),
      messageKey: (error as { messageKey?: string }).messageKey,
    });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    history,
    store,
    ...(database ? { database } : {}),
    ...(policy ? { policy } : {}),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (database) await database.close();
      if (previousRestricted === undefined) delete process.env.RESTRICTED_MODE;
      else process.env.RESTRICTED_MODE = previousRestricted;
      configureClientAddresses(previousAddresses);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const request = (
  harness: Harness,
  pathname: string,
  init: {
    method?: string;
    user?: string;
    body?: unknown;
    forwardedFor?: string;
    fetchSite?: string;
  } = {},
) => fetch(`${harness.base}${pathname}`, {
  method: init.method ?? "GET",
  headers: {
    "x-user": init.user ?? ADMIN,
    "x-forwarded-for": init.forwardedFor ?? "203.0.113.10",
    ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    ...(init.fetchSite === undefined ? {} : { "sec-fetch-site": init.fetchSite }),
  },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});

const get = (harness: Harness, pathname: string, init: { user?: string; forwardedFor?: string } = {}) =>
  request(harness, pathname, init);

const assertPrivate = (response: Response, label: string) => {
  assert.equal(response.headers.get("cache-control"), "private, no-store", label);
};

const messageKey = async (response: Response) =>
  (await response.json() as { messageKey?: string }).messageKey;

const tableCount = async (
  database: AppDatabase,
  table: string,
  where = "",
  params: Parameters<AppDatabase["get"]>[1] = [],
) => (await database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`, params))?.count ?? 0;

test("administrators can read both history endpoints without caching", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await harness.history.record({
    outcome: "success",
    address: { resolved: true, address: "203.0.113.10" },
    userId: ADMIN,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0 Safari/537.36",
  });
  for (const endpoint of ["/api/security/sign-ins/summary?hours=24", "/api/security/sign-ins?hours=24"]) {
    const response = await get(harness, endpoint);
    assert.equal(response.status, 200, endpoint);
    assert.equal(response.headers.get("cache-control"), "private, no-store", endpoint);
    assert.equal((await response.json() as { available: boolean }).available, true);
  }
});

test("ordinary and child accounts are both refused", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const user of [USER, CHILD]) {
    for (const pathname of ["/api/security/sign-ins/summary?hours=24", "/api/security/sign-ins?hours=24"]) {
      const response = await get(harness, pathname, { user });
      assert.equal(response.status, 403, `${user} ${pathname}`);
      assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.notAllowed");
    }
  }
});

test("restricted mode denies both history GETs even to an administrator", async (t) => {
  const harness = await mount({ restricted: true });
  t.after(harness.close);
  for (const pathname of ["/api/security/sign-ins/summary?hours=24", "/api/security/sign-ins?hours=24"]) {
    const response = await get(harness, pathname);
    assert.equal(response.status, 403, pathname);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.restricted");
  }
});

test("every query parameter is validated and invalid input is a 400", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const pathname of [
    "/api/security/sign-ins/summary",
    "/api/security/sign-ins/summary?hours=0",
    "/api/security/sign-ins/summary?hours=2161",
    "/api/security/sign-ins?hours=24&limit=0",
    "/api/security/sign-ins?hours=24&limit=101",
    "/api/security/sign-ins?hours=24&limit=1.5",
    "/api/security/sign-ins?hours=24&outcome=unknown",
    "/api/security/sign-ins?hours=24&source=not-an-address",
    "/api/security/sign-ins?hours=24&before=%25%25%25",
    "/api/security/sign-ins?hours=24&extra=1",
  ]) {
    const response = await get(harness, pathname);
    assert.equal(response.status, 400, pathname);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  }
  const canonical = await get(harness, "/api/security/sign-ins?hours=24&source=2001%3A0db8%3A%3A1");
  assert.equal(canonical.status, 200);
});

test("paging accepts the issued cursor and rejects a corrupted copy", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const input = {
    outcome: "success", address: { resolved: true, address: "203.0.113.8" }, userId: ADMIN, deviceName: "Living room TV",
  } as const;
  const ids = await Promise.all([harness.history.record(input), harness.history.record(input)]);
  const endpoint = "/api/security/sign-ins?hours=1&limit=1";
  const first = await get(harness, endpoint);
  assert.equal(first.status, 200);
  const page = await first.json() as { items: { id: string; deviceName: string | null }[]; next: string };
  assert.ok(page.next);
  assert.equal(page.items[0]?.deviceName, "Living room TV");
  const second = await get(harness, endpoint + "&before=" + page.next);
  assert.equal(second.status, 200);
  const last = await second.json() as { items: { id: string }[]; next?: string };
  assert.deepEqual([...page.items, ...last.items].map(({ id }) => id).sort(), ids.sort());
  assert.equal(last.next, undefined);
  const invalid = await get(harness, endpoint + "&before=" + page.next + "!");
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json() as { messageKey: string }).messageKey, "err.invalidRequest");
});

test("JSON-only installs advertise that persistent history is unavailable", async (t) => {
  const harness = await mount({ available: false });
  t.after(harness.close);
  for (const pathname of ["/api/security/sign-ins/summary?hours=24", "/api/security/sign-ins?hours=24"]) {
    const response = await get(harness, pathname);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { available: false });
  }
});

test("administrators create, list and remove overlapping manual bans", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const firstResponse = await request(harness, "/api/security/bans", {
    method: "POST",
    body: { range: "198.51.100.0/24", duration: "day", reason: "Repeated failures" },
  });
  assertPrivate(firstResponse, "create ban");
  assert.equal(firstResponse.status, 201);
  const first = await firstResponse.json() as BanRule;
  assert.equal(first.kind, "manual");
  assert.equal(first.range, "198.51.100.0/24");
  assert.equal(first.reason, "Repeated failures");

  const secondResponse = await request(harness, "/api/security/bans", {
    method: "POST",
    body: { range: "198.51.100.7", duration: "week", reason: "One host" },
  });
  assertPrivate(secondResponse, "create overlapping ban");
  assert.equal(secondResponse.status, 201);
  const second = await secondResponse.json() as BanRule;

  const listResponse = await get(harness, "/api/security/rules");
  assertPrivate(listResponse, "list bans");
  assert.equal(listResponse.status, 200);
  const listed = await listResponse.json() as { bans: BanRule[] };
  assert.equal(listed.bans.find((ban) => ban.id === first.id)?.kind, "manual");

  const removeResponse = await request(harness, `/api/security/bans/${first.id}`, { method: "DELETE" });
  assertPrivate(removeResponse, "remove ban");
  assert.equal(removeResponse.status, 200);
  const removed = await removeResponse.json() as { removed: BanRule; overlapping: BanRule[] };
  assert.equal(removed.removed.id, first.id);
  assert.deepEqual(removed.overlapping.map((ban) => ban.id), [second.id]);
  const againResponse = await request(harness, `/api/security/bans/${first.id}`, { method: "DELETE" });
  assertPrivate(againResponse, "remove missing ban");
  assert.equal(againResponse.status, 404);
  assert.equal(await messageKey(againResponse), "err.signInRuleNotFound");

  const afterResponse = await get(harness, "/api/security/rules");
  assert.equal(afterResponse.status, 200);
  const after = await afterResponse.json() as { bans: BanRule[] };
  assert.equal(after.bans.some((ban) => ban.id === first.id), false);
  assert.equal(after.bans.some((ban) => ban.id === second.id), true);
});

test("ban creation refuses the requester's own address and an unresolved address", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const requester = "198.51.100.9";

  const ownListResponse = await get(harness, "/api/security/rules", { forwardedFor: requester });
  assertPrivate(ownListResponse, "list own address");
  assert.equal(ownListResponse.status, 200);
  const ownList = await ownListResponse.json() as {
    available: boolean;
    bans: BanRule[];
    exceptions: unknown[];
    currentAddress: string | null;
    canCreateBan: boolean;
  };
  assert.equal(ownList.available, true);
  assert.deepEqual(ownList.bans, []);
  assert.equal(ownList.exceptions.length, 6);
  assert.equal(ownList.currentAddress, requester);
  assert.equal(ownList.canCreateBan, true);

  const ownBanResponse = await request(harness, "/api/security/bans", {
    method: "POST",
    forwardedFor: requester,
    body: { range: "198.51.100.0/24", duration: "day", reason: "Own range" },
  });
  assertPrivate(ownBanResponse, "ban own address");
  assert.equal(ownBanResponse.status, 409);
  assert.equal(await messageKey(ownBanResponse), "err.signInRuleCoversSelf");

  const unresolvedResponse = await get(harness, "/api/security/rules", { forwardedFor: "not-an-address" });
  assertPrivate(unresolvedResponse, "list unresolved address");
  assert.equal(unresolvedResponse.status, 200);
  const unresolved = await unresolvedResponse.json() as { currentAddress: string | null; canCreateBan: boolean };
  assert.equal(unresolved.currentAddress, null);
  assert.equal(unresolved.canCreateBan, false);

  const unresolvedBanResponse = await request(harness, "/api/security/bans", {
    method: "POST",
    forwardedFor: "not-an-address",
    body: { range: "203.0.113.0/24", duration: "day", reason: "Unresolved" },
  });
  assertPrivate(unresolvedBanResponse, "ban unresolved address");
  assert.equal(unresolvedBanResponse.status, 409);
  assert.equal(await messageKey(unresolvedBanResponse), "err.signInRuleUnresolvedAddress");
});

test("administrators add, list and remove address exceptions", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const initialResponse = await get(harness, "/api/security/rules");
  assert.equal(initialResponse.status, 200);
  const initial = await initialResponse.json() as { exceptions: Array<{ id: string }> };
  assert.equal(initial.exceptions.length, 6);

  const createResponse = await request(harness, "/api/security/exceptions", {
    method: "POST",
    body: { range: "203.0.113.0/24" },
  });
  assertPrivate(createResponse, "create exception");
  assert.equal(createResponse.status, 201);
  const created = await createResponse.json() as { id: string; range: string };
  assert.equal(created.range, "203.0.113.0/24");

  const listedResponse = await get(harness, "/api/security/rules");
  assert.equal(listedResponse.status, 200);
  const listed = await listedResponse.json() as { exceptions: Array<{ id: string }> };
  assert.equal(listed.exceptions.length, 7);
  assert.equal(listed.exceptions.some((entry) => entry.id === created.id), true);

  const removeResponse = await request(harness, `/api/security/exceptions/${created.id}`, { method: "DELETE" });
  assertPrivate(removeResponse, "remove exception");
  assert.equal(removeResponse.status, 204);
  const againResponse = await request(harness, `/api/security/exceptions/${created.id}`, { method: "DELETE" });
  assertPrivate(againResponse, "remove missing exception");
  assert.equal(againResponse.status, 404);
  assert.equal(await messageKey(againResponse), "err.signInRuleNotFound");
});

test("account locks show their current username and can be removed", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const source of ["198.51.100.20", "198.51.100.21", "198.51.100.22"]) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await harness.policy!.recordFailure({
        address: { resolved: true, address: source },
        key: { kind: "account", id: USER },
      });
    }
  }

  const firstResponse = await get(harness, "/api/security/locks");
  assertPrivate(firstResponse, "list locks");
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json() as { locks: Array<{ userId: string; username: string; until: number }> };
  assert.equal(first.locks.find((lock) => lock.userId === USER)?.username, USER);

  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === USER ? { ...user, username: "Renamed member" } : user);
  });
  const renamedResponse = await get(harness, "/api/security/locks");
  assert.equal(renamedResponse.status, 200);
  const renamed = await renamedResponse.json() as { locks: Array<{ userId: string; username: string }> };
  assert.equal(renamed.locks.find((lock) => lock.userId === USER)?.username, "Renamed member");

  const removeResponse = await request(harness, `/api/security/locks/${USER}`, { method: "DELETE" });
  assertPrivate(removeResponse, "remove lock");
  assert.equal(removeResponse.status, 204);
  const againResponse = await request(harness, `/api/security/locks/${USER}`, { method: "DELETE" });
  assertPrivate(againResponse, "remove missing lock");
  assert.equal(againResponse.status, 404);
  assert.equal(await messageKey(againResponse), "err.signInRuleNotFound");
});

test("new rule and lock bodies are strict and reject before reaching the engine", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const database = harness.database!;
  assert.equal(await tableCount(database, "sign_in_policy_actions"), 0);

  for (const [pathname, body] of [
    ["/api/security/bans", { range: "198.51.100.0/24", duration: "day", reason: "x", extra: true }],
    ["/api/security/bans", { range: "198.51.100.0/24", duration: "month", reason: "x" }],
    ["/api/security/bans", { range: "1".repeat(65), duration: "day", reason: "x" }],
    ["/api/security/bans", { range: "198.51.100.0/24", duration: "day", reason: "x".repeat(401) }],
    ["/api/security/bans", []],
    ["/api/security/exceptions", { range: "203.0.113.0/24", extra: true }],
    ["/api/security/exceptions", { range: "1".repeat(65) }],
    ["/api/security/exceptions", null],
  ] as const) {
    const response = await request(harness, pathname, { method: "POST", body });
    assertPrivate(response, `${pathname} invalid body`);
    assert.equal(response.status, 400, `${pathname} ${JSON.stringify(body)}`);
    assert.equal(await messageKey(response), "err.invalidRequest");
  }
  assert.equal(await tableCount(database, "sign_in_policy_actions"), 0);
  assert.equal(await tableCount(database, "sign_in_bans"), 0);
  assert.equal(await tableCount(database, "sign_in_allow"), 6);
});

test("plain users and restricted mode are refused by every new route", async (t) => {
  const routes = [
    ["GET", "/api/security/rules"],
    ["GET", "/api/security/locks"],
    ["POST", "/api/security/bans"],
    ["DELETE", "/api/security/bans/rule_1"],
    ["POST", "/api/security/exceptions"],
    ["DELETE", "/api/security/exceptions/rule_1"],
    ["DELETE", `/api/security/locks/${USER}`],
  ] as const;
  const ordinary = await mount();
  t.after(ordinary.close);
  for (const [method, pathname] of routes) {
    const response = await request(ordinary, pathname, { method, user: USER });
    assertPrivate(response, `ordinary ${method} ${pathname}`);
    assert.equal(response.status, 403, `${method} ${pathname}`);
    assert.equal(await messageKey(response), "err.notAllowed");
  }

  const restricted = await mount({ restricted: true });
  t.after(restricted.close);
  for (const [method, pathname] of [
    routes[0],
    routes[1],
    routes[2],
    routes[5],
  ] as const) {
    const response = await request(restricted, pathname, { method });
    assertPrivate(response, `restricted ${method} ${pathname}`);
    assert.equal(response.status, 403, `${method} ${pathname}`);
    assert.equal(await messageKey(response), "err.restricted");
  }
});

test("cross-site mutations are refused before the policy changes anything", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const fetchSite of ["cross-site", "same-site"]) {
    for (const [pathname, method, body] of [
      ["/api/security/bans", "POST", { range: "198.51.100.0/24", duration: "day", reason: "Cross-site" }],
      ["/api/security/exceptions/rule_1", "DELETE", undefined],
    ] as const) {
      const response = await request(harness, pathname, { method, body, fetchSite });
      assertPrivate(response, `${fetchSite} ${method} ${pathname}`);
      assert.equal(response.status, 403);
      assert.equal(await messageKey(response), "err.notAllowed");
    }
  }
  assert.equal(await tableCount(harness.database!, "sign_in_policy_actions"), 0);
});

test("every new route and validation response is private and unstoreable", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const [pathname, init] of [
    ["/api/security/rules", {}],
    ["/api/security/rules?extra=1", {}],
    ["/api/security/locks", {}],
    ["/api/security/locks?extra=1", {}],
    ["/api/security/bans", { method: "POST", body: {} }],
    ["/api/security/bans/missing", { method: "DELETE" }],
    ["/api/security/exceptions", { method: "POST", body: {} }],
    ["/api/security/exceptions/missing", { method: "DELETE" }],
    [`/api/security/locks/${USER}`, { method: "DELETE" }],
  ] as const) {
    const response = await request(harness, pathname, init);
    assertPrivate(response, `${init.method ?? "GET"} ${pathname}`);
  }
});

test("unavailable policy reads and writes advertise the same status to every route", async (t) => {
  for (const policy of ["detached", "missing"] as const) {
    const harness = await mount({ available: false, policy });
    t.after(harness.close);
    for (const pathname of ["/api/security/rules", "/api/security/locks"]) {
      const response = await get(harness, pathname);
      assertPrivate(response, `${policy} ${pathname}`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { available: false });
    }
    for (const [pathname, method] of [
      ["/api/security/bans", "POST"],
      ["/api/security/bans/missing", "DELETE"],
      ["/api/security/exceptions", "POST"],
      ["/api/security/exceptions/missing", "DELETE"],
      [`/api/security/locks/${USER}`, "DELETE"],
    ] as const) {
      const response = await request(harness, pathname, { method });
      assertPrivate(response, `${policy} ${method} ${pathname}`);
      assert.equal(response.status, 409);
      assert.equal(await messageKey(response), "err.signInUnavailable");
    }
  }
});

test("an engine storage failure is a 503 and leaves no ban or audit row", async (t) => {
  const harness = await mount({
    wrap: (target) => new Proxy(target, {
      get(value, property) {
        if (property === "batch") {
          return (_statements: Statement[]) => Promise.reject(new StorageError("sql", "injected batch failure"));
        }
        const member = Reflect.get(value, property, value) as unknown;
        return typeof member === "function" ? member.bind(value) : member;
      },
    }),
  });
  t.after(harness.close);

  const response = await request(harness, "/api/security/bans", {
    method: "POST",
    body: { range: "198.51.100.0/24", duration: "day", reason: "Storage failure" },
  });
  assertPrivate(response, "failed ban write");
  assert.equal(response.status, 503);
  assert.equal(await messageKey(response), "err.signInUnavailable");

  const listed = await get(harness, "/api/security/rules");
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json() as { bans: BanRule[] }).bans, []);
  assert.equal(await tableCount(harness.database!, "sign_in_policy_actions"), 0);
});

test("the lock list leaves out accounts that no longer exist", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const source of ["198.51.100.30", "198.51.100.31", "198.51.100.32"]) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await harness.policy!.recordFailure({
        address: { resolved: true, address: source },
        key: { kind: "account", id: USER },
      });
    }
  }
  await harness.store.update((state) => {
    state.users = (state.users ?? []).filter((user) => user.id !== USER);
  });
  const response = await get(harness, "/api/security/locks");
  assert.equal(response.status, 200);
  assert.deepEqual(((await response.json()) as { locks: unknown[] }).locks, []);
});

test("the rule and lock lists take no query keys", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const pathname of ["/api/security/rules?x=1", "/api/security/locks?x=1"]) {
    const response = await get(harness, pathname);
    assertPrivate(response, pathname);
    assert.equal(response.status, 400, pathname);
    assert.equal(await messageKey(response), "err.invalidRequest");
  }
});
