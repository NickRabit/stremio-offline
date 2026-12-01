import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { restrictedMiddleware } from "../restricted.js";
import { roleMiddleware } from "../roles.js";
import { SignInHistory } from "../sign-in-history.js";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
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
  close(): Promise<void>;
}

async function mount(available = true, restricted = false): Promise<Harness> {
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
  const database: AppDatabase | undefined = available ? await openAppDatabase({ dataDir: dir }) : undefined;
  const history = new SignInHistory({ now: () => Date.now() });
  if (database) history.attachDatabase(database);

  const currentUser = (req: express.Request): UserRecord | undefined =>
    store.users().find((user) => user.id === req.get("x-user"));
  const ctx: RouteContext = {
    store,
    signInHistory: history,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
  };

  const previousRestricted = process.env.RESTRICTED_MODE;
  if (restricted) process.env.RESTRICTED_MODE = "1";
  else delete process.env.RESTRICTED_MODE;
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
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (database) await database.close();
      if (previousRestricted === undefined) delete process.env.RESTRICTED_MODE;
      else process.env.RESTRICTED_MODE = previousRestricted;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const get = (harness: Harness, pathname: string, user = ADMIN) =>
  fetch(`${harness.base}${pathname}`, { headers: { "x-user": user } });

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
      const response = await get(harness, pathname, user);
      assert.equal(response.status, 403, `${user} ${pathname}`);
      assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.notAllowed");
    }
  }
});

test("restricted mode denies both history GETs even to an administrator", async (t) => {
  const harness = await mount(true, true);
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
    outcome: "success", address: { resolved: true, address: "203.0.113.8" }, userId: ADMIN,
  } as const;
  const ids = await Promise.all([harness.history.record(input), harness.history.record(input)]);
  const endpoint = "/api/security/sign-ins?hours=1&limit=1";
  const first = await get(harness, endpoint);
  assert.equal(first.status, 200);
  const page = await first.json() as { items: { id: string }[]; next: string };
  assert.ok(page.next);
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
  const harness = await mount(false);
  t.after(harness.close);
  for (const pathname of ["/api/security/sign-ins/summary?hours=24", "/api/security/sign-ins?hours=24"]) {
    const response = await get(harness, pathname);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { available: false });
  }
});
