import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { configureClientAddresses, installedClientAddressConfig } from "../client-address.js";
import { messageKeyOf } from "../errors.js";
import { roleMiddleware } from "../roles.js";
import type { UserRecord } from "../users.js";
import { registerNetworkRoutes } from "./network.js";

const USERS = new Map<string, UserRecord>([
  ["ada", { id: "usr_00000001", username: "ada", role: "admin" } as UserRecord],
  ["bob", { id: "usr_00000002", username: "bob", role: "user" } as UserRecord],
  ["kid", { id: "usr_00000003", username: "kid", role: "user", child: true } as UserRecord],
]);

const mount = async (homeNetworks: string[] = []) => {
  let ranges = homeNetworks;
  const currentUser = (req: express.Request) => USERS.get(req.header("x-user") ?? "");
  const app = express();
  app.use("/api", (req, res, next) => {
    if (!currentUser(req)) return res.status(401).json({ error: "Not signed in.", messageKey: "err.notSignedIn" });
    next();
  });
  app.use("/api", roleMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const user = currentUser(req);
      return user ? { child: Boolean(user.child), catalogue: Boolean(user.catalogue) } : undefined;
    },
  }));
  registerNetworkRoutes(app, { store: { settings: () => ({ homeNetworks: ranges }) } });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    setHomeNetworks: (next: string[]) => { ranges = next; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const api = (base: string, user?: string, forwardedFor?: string) =>
  fetch(`${base}/api/network`, {
    headers: {
      ...(user ? { "x-user": user } : {}),
      ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
    },
  });

test("GET /api/network reports home and away from the resolved address", async (t) => {
  const previous = installedClientAddressConfig();
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(previous));
  const harness = await mount();
  t.after(harness.close);

  const home = await api(harness.base, "ada", "192.168.1.20");
  assert.equal(home.status, 200);
  assert.equal(home.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await home.json(), { away: false });

  const away = await api(harness.base, "ada", "203.0.113.20");
  assert.equal(away.status, 200);
  assert.equal(away.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await away.json(), { away: true });

  harness.setHomeNetworks(["203.0.113.0/24"]);
  const configuredHome = await api(harness.base, "ada", "203.0.113.20");
  assert.equal(configuredHome.status, 200);
  assert.deepEqual(await configuredHome.json(), { away: false });
});

test("GET /api/network allows ordinary and child accounts and refuses signed-out callers", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  assert.equal((await api(harness.base, "bob")).status, 200);
  assert.equal((await api(harness.base, "kid")).status, 200);

  const signedOut = await api(harness.base);
  assert.equal(signedOut.status, 401);
  assert.equal((await signedOut.json() as { messageKey?: string }).messageKey, "err.notSignedIn");
});
