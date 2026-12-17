import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { configureClientAddresses } from "../client-address.js";
import {
  createSession, hashPassword, parseCookies, readSession, SESSION_COOKIE, sessionUserId, type SessionInfo,
} from "../auth.js";
import { messageKeyOf } from "../errors.js";
import {
  OPEN_PATHS, passwordChangeMiddleware, roleMiddleware, twoFactorSetupMiddleware,
} from "../roles.js";
import { restrictedMiddleware } from "../restricted.js";
import { defaultInstanceSettings, Store } from "../store.js";
import { totpAt, totpCounter } from "../totp.js";
import { emptyUserData, findUserById, twoFactorSetupRequired, type UserRecord } from "../users.js";
import { registerAuthRoutes } from "./auth.js";
import type { RouteContext } from "./context.js";
import { registerUsersRoutes, type UsersDeps } from "./users.js";

const FACTOR_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

interface Harness {
  base: string;
  store: Store;
  close(): Promise<void>;
}

const requiredSettings = (required: boolean) => ({
  ...defaultInstanceSettings(),
  ...(required ? { requireAdminTwoFactor: true } : {}),
});

const mount = async (options: {
  requireAdminTwoFactor?: boolean;
  mustChangePassword?: boolean;
  factor?: boolean;
} = {}): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-two-factor-gates-"));
  const admin: UserRecord = {
    id: "usr_00000001",
    username: "owner",
    passwordHash: await hashPassword("current-secret"),
    secret: "account-secret",
    role: "admin",
    createdAt: "2026-01-01T00:00:00.000Z",
    permissions: { downloadToLibrary: true, downloadToDevice: true },
    permissionsVersion: 0,
    ...(options.mustChangePassword ? { mustChangePassword: true } : {}),
    ...(options.factor ? {
      twoFactor: {
        enabledAt: "2026-01-01T00:00:00.000Z",
        apps: [{
          id: "tfa_00000001",
          name: "",
          secret: FACTOR_SECRET,
          addedAt: "2026-01-01T00:00:00.000Z",
          lastStep: -1,
        }],
        recovery: ["a".repeat(64)],
      },
    } : {}),
  };
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: [],
    settings: requiredSettings(Boolean(options.requireAdminTwoFactor)),
    defaultsInstalled: true,
    users: [admin],
    userData: { [admin.id]: emptyUserData() },
    libraries: [],
  }));
  const store = new Store(dir, dir);
  await store.load();
  const currentSession = (req: express.Request): SessionInfo | undefined => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const id = sessionUserId(token);
    const user = id ? findUserById(store.users(), id) : undefined;
    if (!user || user.disabled) return undefined;
    const info = readSession(user.secret, token);
    if (!info || info.userId !== user.id) return undefined;
    return user.revoked?.[info.sid] ? undefined : info;
  };
  const currentUser = (req: express.Request): UserRecord | undefined => {
    const session = currentSession(req);
    return session ? findUserById(store.users(), session.userId) : undefined;
  };
  const ctx: RouteContext = {
    store,
    needsSetup: () => !store.users().length,
    currentSession,
    currentUser,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
  };
  const deps: UsersDeps = {
    ...ctx,
    deleteUserAccess: async () => undefined,
    permissionsChanged: async () => undefined,
    listOwner: () => undefined,
    listName: () => undefined,
    trackerSummary: () => [],
    trackerDisconnect: async () => undefined,
  };

  const app = express();
  // Requests name their source through `x-forwarded-for`, as behind a trusted proxy.
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  app.use(express.json());
  app.use("/api", (req, res, next) => {
    if (OPEN_PATHS.has(req.path)) return next();
    if (!currentUser(req)) return res.status(401).json({ error: "Not signed in.", messageKey: "err.notSignedIn" });
    next();
  });
  app.use("/api", roleMiddleware({
    isOpen: (req) => OPEN_PATHS.has(req.path),
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const user = currentUser(req);
      return user ? { child: Boolean(user.child), catalogue: Boolean(user.child && user.catalogue) } : undefined;
    },
  }));
  app.use("/api", passwordChangeMiddleware({
    isOpen: (req) => OPEN_PATHS.has(req.path),
    isInternal: () => false,
    mustChange: (req) => currentUser(req)?.mustChangePassword,
  }));
  app.use("/api", twoFactorSetupMiddleware({
    isOpen: (req) => OPEN_PATHS.has(req.path),
    isInternal: () => false,
    required: (req) => {
      const user = currentUser(req);
      return user ? twoFactorSetupRequired(user, store.settings()) : false;
    },
  }));
  app.use("/api", restrictedMiddleware({
    isOpen: (req) => OPEN_PATHS.has(req.path),
    isInternal: () => false,
  }));
  registerAuthRoutes(app, ctx);
  registerUsersRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    store,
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

const passwordSignIn = async (harness: Harness, ip: string) => {
  const response = await api(harness.base, "/api/auth/login", {
    method: "POST", body: { username: "owner", password: "current-secret" }, ip,
  });
  return response;
};

const cookieOf = (response: Response) => {
  const token = parseCookies(response.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  return `${SESSION_COOKIE}=${token}`;
};

const withRestrictedMode = async (enabled: boolean, run: () => Promise<void>): Promise<void> => {
  const previous = process.env.RESTRICTED_MODE;
  if (enabled) process.env.RESTRICTED_MODE = "1";
  else delete process.env.RESTRICTED_MODE;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.RESTRICTED_MODE;
    else process.env.RESTRICTED_MODE = previous;
  }
};

test("a code sign-in without a session passes the full gate chain in normal and restricted mode", async (t) => {
  for (const restricted of [false, true]) {
    await withRestrictedMode(restricted, async () => {
      const harness = await mount({ factor: true });
      try {
        const response = await passwordSignIn(harness, restricted ? "10.70.0.2" : "10.70.0.1");
        assert.equal(response.status, 401);
        const body = await response.json() as { messageKey?: string; challenge?: string };
        assert.equal(body.messageKey, "err.secondFactorRequired");
        assert.equal(response.headers.get("set-cookie"), null);
        const code = totpAt(FACTOR_SECRET, totpCounter(Date.now()));
        const signedIn = await api(harness.base, "/api/auth/login/code", {
          method: "POST",
          body: { challenge: body.challenge, code },
          ip: restricted ? "10.70.0.2" : "10.70.0.1",
        });
        assert.equal(signedIn.status, 200);
        const cookie = cookieOf(signedIn);
        const users = await api(harness.base, "/api/users", { cookie });
        assert.equal(users.status, 200);
      } finally {
        await harness.close();
      }
    });
  }
});

test("a gated administrator reaches only setup and finishes enrolment in restricted mode", async (t) => {
  await withRestrictedMode(true, async () => {
    const harness = await mount({ requireAdminTwoFactor: true });
    t.after(harness.close);
    const login = await passwordSignIn(harness, "10.71.0.1");
    assert.equal(login.status, 200);
    assert.equal((await login.json() as { twoFactorSetupRequired?: boolean }).twoFactorSetupRequired, true);
    const cookie = cookieOf(login);

    for (const request of [
      { method: "GET", path: "/api/users" },
      { method: "PATCH", path: "/api/auth/pin", body: { currentPassword: "current-secret", pin: "1234" } },
    ]) {
      const refused = await api(harness.base, request.path, { method: request.method, body: request.body, cookie });
      assert.equal(refused.status, 403, `${request.method} ${request.path}`);
      assert.equal(await keyOf(refused), "err.twoFactorSetupRequired");
    }

    const setup = await api(harness.base, "/api/auth/two-factor/setup", {
      method: "POST", cookie, body: { currentPassword: "current-secret" },
    });
    assert.equal(setup.status, 200);
    const { secret } = await setup.json() as { secret: string };
    const enabled = await api(harness.base, "/api/auth/two-factor/enable", {
      method: "POST", cookie, body: { code: totpAt(secret, totpCounter(Date.now())) },
    });
    assert.equal(enabled.status, 200);
    const users = await api(harness.base, "/api/users", { cookie: cookieOf(enabled) });
    assert.equal(users.status, 200);
  });
});

test("restricted mode refuses voluntary two-factor setup", async (t) => {
  await withRestrictedMode(true, async () => {
    const harness = await mount();
    t.after(harness.close);
    const login = await passwordSignIn(harness, "10.72.0.1");
    const response = await api(harness.base, "/api/auth/two-factor/setup", {
      method: "POST", cookie: cookieOf(login), body: { currentPassword: "current-secret" },
    });
    assert.equal(response.status, 403);
    assert.equal(await keyOf(response), "err.restricted");
  });
});

test("the password gate comes first when an administrator owes both changes", async (t) => {
  const harness = await mount({ requireAdminTwoFactor: true, mustChangePassword: true });
  t.after(harness.close);
  const login = await passwordSignIn(harness, "10.73.0.1");
  const changed = await api(harness.base, "/api/auth/password", {
    method: "PATCH", cookie: cookieOf(login),
    body: { currentPassword: "current-secret", newPassword: "new-private-secret" },
  });
  assert.equal(changed.status, 200);
  const cookie = cookieOf(changed);
  const me = await api(harness.base, "/api/auth/me", { cookie });
  const body = await me.json() as { mustChangePassword?: boolean; twoFactorSetupRequired?: boolean };
  assert.equal(body.mustChangePassword, false);
  assert.equal(body.twoFactorSetupRequired, true);
  const users = await api(harness.base, "/api/users", { cookie });
  assert.equal(users.status, 403);
  assert.equal(await keyOf(users), "err.twoFactorSetupRequired");
});

test("an operator reset lets the only required administrator recover through setup in restricted mode", async (t) => {
  await withRestrictedMode(true, async () => {
    const harness = await mount({
      requireAdminTwoFactor: true,
      mustChangePassword: true,
      factor: true,
    });
    t.after(harness.close);
    const reset = await harness.store.resetPasswordFromEnv("owner", "recovered-secret");
    assert.equal(reset.outcome, "reset");
    if (reset.outcome === "reset") assert.equal(reset.hadTwoFactor, true);

    const login = await api(harness.base, "/api/auth/login", {
      method: "POST",
      body: { username: "owner", password: "recovered-secret" },
      ip: "10.74.0.1",
    });
    assert.equal(login.status, 200);
    const loginBody = await login.json() as {
      mustChangePassword?: boolean;
      twoFactorSetupRequired?: boolean;
    };
    assert.equal(loginBody.mustChangePassword, false);
    assert.equal(loginBody.twoFactorSetupRequired, true);
    const cookie = cookieOf(login);

    const gated = await api(harness.base, "/api/users", { cookie });
    assert.equal(gated.status, 403);
    assert.equal(await keyOf(gated), "err.twoFactorSetupRequired");

    const setup = await api(harness.base, "/api/auth/two-factor/setup", {
      method: "POST",
      cookie,
      body: { currentPassword: "recovered-secret" },
    });
    assert.equal(setup.status, 200);
    const { secret } = await setup.json() as { secret: string };
    const enabled = await api(harness.base, "/api/auth/two-factor/enable", {
      method: "POST",
      cookie,
      body: { code: totpAt(secret, totpCounter(Date.now())) },
    });
    assert.equal(enabled.status, 200);

    const users = await api(harness.base, "/api/users", { cookie: cookieOf(enabled) });
    assert.equal(users.status, 200);
  });
});
