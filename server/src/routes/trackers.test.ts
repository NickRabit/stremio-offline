import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { AppError, messageKeyOf } from "../errors.js";
import { ForbiddenError, isChildAllowed } from "../roles.js";
import type { TrackerConnect, ConnectStatus } from "../trackers/connect.js";
import type { TrackerService } from "../trackers/service.js";
import type { TrackerLinkStore } from "../trackers/link-store.js";
import type { TrackerSync } from "../trackers/sync.js";
import { TraktError } from "../trackers/trakt-client.js";
import { registerTrackerRoutes, type TrackerRoutesDeps } from "./trackers.js";

const ADA = "usr_00000001";
const BOB = "usr_00000002";

async function mount(t: { after(fn: () => Promise<void>): void }) {
  const state = {
    enabled: true,
    clientId: "client-id-1234567890",
    keyConfigured: true,
    probeError: undefined as unknown,
    status: { status: "none" } as ConnectStatus,
    startError: undefined as unknown,
    cancelled: [] as string[],
    started: [] as string[],
    disconnected: [] as string[],
    syncRequests: [] as string[],
    trackerLinked: true,
  };
  const connect = {
    start: async (userId: string) => {
      state.started.push(userId);
      if (state.startError) throw state.startError;
      const pending: ConnectStatus = {
        status: "pending",
        userCode: "ABCD",
        verificationUrl: "https://trakt.example/device",
        expiresAt: "2026-01-01T00:05:00.000Z",
      };
      state.status = pending;
      return pending;
    },
    status: () => state.status,
    cancel: (userId: string) => {
      state.cancelled.push(userId);
      state.status = { status: "none" };
    },
  } as unknown as TrackerConnect;
  const service = {
    overview: () => ({
      enabled: true,
      clientIdConfigured: true,
      keyAvailable: true,
      links: [{
        provider: "trakt",
        serviceUserName: "Ada",
        state: "ok",
        linkedAt: "2026-01-01T00:00:00.000Z",
        pending: 2,
        couldNotSend: 1,
        syncing: false,
      }],
    }),
    disconnect: async (userId: string) => { state.disconnected.push(userId); },
  } as unknown as TrackerService;
  const sync = {
    request: (userId: string) => { state.syncRequests.push(userId); },
  } as unknown as TrackerSync;
  const deps = {
    store: {},
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser: (req: express.Request) => ({
      id: req.header("x-user") ?? ADA,
      username: "adult",
      role: "user",
    }),
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    connect,
    service,
    sync,
    links: {
      enabled: () => state.enabled,
      link: (_userId: string, provider: "trakt") => state.trackerLinked && provider === "trakt"
        ? {} as ReturnType<TrackerLinkStore["link"]>
        : undefined,
    } as unknown as TrackerLinkStore,
    secrets: {
      keyConfigured: () => state.keyConfigured,
      put: async () => {
        if (state.probeError) throw state.probeError;
        return "probe-ref";
      },
      get: async () => "{}",
      remove: async () => undefined,
    } as unknown as TrackerRoutesDeps["secrets"],
    clientId: () => state.clientId,
  } as unknown as TrackerRoutesDeps;
  const app = express();
  app.use((req, _res, next) => {
    if (req.header("x-child") === "1" && !isChildAllowed(req.method, req.path.replace(/^\/api/, ""), true)) {
      next(new ForbiddenError());
      return;
    }
    next();
  });
  registerTrackerRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { base, state };
}

const api = (base: string, path: string, method = "GET", user = BOB) =>
  fetch(`${base}${path}`, { method, headers: { "x-user": user } });

test("ordinary account routes use the session account and never expose tracker secrets", async (t) => {
  const harness = await mount(t);
  const overview = await api(harness.base, "/api/trackers");
  assert.equal(overview.status, 200);
  const overviewBody = await overview.json();
  assert.deepEqual(overviewBody, {
    enabled: true,
    clientIdConfigured: true,
    keyAvailable: true,
    links: [{
      provider: "trakt",
      serviceUserName: "Ada",
      state: "ok",
      linkedAt: "2026-01-01T00:00:00.000Z",
      pending: 2,
      couldNotSend: 1,
      syncing: false,
    }],
  });

  const started = await api(harness.base, "/api/trackers/trakt/connect", "POST");
  assert.equal(started.status, 200);
  assert.equal((await started.json() as ConnectStatus).status, "pending");
  assert.deepEqual(harness.state.started, [BOB]);

  const status = await api(harness.base, "/api/trackers/trakt/connect");
  assert.equal(status.status, 200);
  assert.equal((await status.json() as ConnectStatus).status, "pending");

  const cancelled = await api(harness.base, "/api/trackers/trakt/connect", "DELETE");
  assert.equal(cancelled.status, 204);
  assert.deepEqual(harness.state.cancelled, [BOB]);

  const disconnected = await api(harness.base, "/api/trackers/trakt", "DELETE");
  assert.equal(disconnected.status, 204);
  assert.deepEqual(harness.state.disconnected, [BOB]);

  const sync = await api(harness.base, "/api/trackers/trakt/sync", "POST");
  assert.equal(sync.status, 202);
  // The web client reads every answer but a 204 as JSON; Safari fails an empty body.
  assert.deepEqual(await sync.json(), { syncing: true });
  assert.deepEqual(harness.state.syncRequests, [BOB]);

  const wire = JSON.stringify([overviewBody]);
  for (const secret of ["accessToken", "refreshToken", "secretRef"]) assert.equal(wire.includes(secret), false);
});

test("Sync now refuses an account with no Trakt link", async (t) => {
  const harness = await mount(t);
  harness.state.trackerLinked = false;
  const response = await api(harness.base, "/api/trackers/trakt/sync", "POST");
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.trackerNotLinked");
  assert.deepEqual(harness.state.syncRequests, []);
});

test("Sync now is forbidden for a child account", async (t) => {
  const harness = await mount(t);
  const response = await fetch(`${harness.base}/api/trackers/trakt/sync`, {
    method: "POST",
    headers: { "x-user": BOB, "x-child": "1" },
  });
  assert.equal(response.status, 403);
  assert.deepEqual(harness.state.syncRequests, []);
});

test("tracker routes map unavailable storage, missing configuration and Trakt failures", async (t) => {
  const harness = await mount(t);
  harness.state.enabled = false;
  const unavailable = await api(harness.base, "/api/trackers");
  assert.equal(unavailable.status, 409);
  assert.equal((await unavailable.json() as { messageKey?: string }).messageKey, "err.trackersUnavailable");

  harness.state.enabled = true;
  harness.state.clientId = "";
  const missingId = await api(harness.base, "/api/trackers/trakt/connect", "POST");
  assert.equal(missingId.status, 409);
  assert.equal((await missingId.json() as { messageKey?: string }).messageKey, "err.trackerClientIdMissing");

  harness.state.clientId = "client-id-1234567890";
  harness.state.keyConfigured = false;
  const missingKey = await api(harness.base, "/api/trackers/trakt/connect", "POST");
  assert.equal(missingKey.status, 409);
  assert.equal((await missingKey.json() as { messageKey?: string }).messageKey, "err.trackerKeyUnavailable");

  harness.state.keyConfigured = true;
  harness.state.probeError = new Error("The key cannot be read.");
  const unreadableKey = await api(harness.base, "/api/trackers/trakt/connect", "POST");
  assert.equal(unreadableKey.status, 409);
  assert.equal((await unreadableKey.json() as { messageKey?: string }).messageKey, "err.trackerKeyUnavailable");

  harness.state.probeError = undefined;
  harness.state.startError = new AppError("Busy", "err.trackerBusy", 429);
  const busy = await api(harness.base, "/api/trackers/trakt/connect", "POST");
  assert.equal(busy.status, 429);
  assert.equal((await busy.json() as { messageKey?: string }).messageKey, "err.trackerBusy");

  harness.state.startError = new TraktError(503, "server");
  const unreachable = await api(harness.base, "/api/trackers/trakt/connect", "POST");
  assert.equal(unreachable.status, 502);
  assert.equal((await unreachable.json() as { messageKey?: string }).messageKey, "err.trackerUnreachable");
});
