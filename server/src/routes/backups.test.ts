import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import express from "express";
import { messageKeyOf } from "../errors.js";
import type { InstanceBackups } from "../instance-backup.js";
import type { State, Store } from "../store.js";
import type { UserRecord } from "../users.js";
import { registerBackupRoutes } from "./backups.js";

async function mount(t: TestContext) {
  const admin = { id: "usr_1", username: "ada", role: "admin", secret: "s" } as UserRecord;
  const state = { users: [{ ...admin }], settings: {} } as unknown as State;
  const calls = { writes: 0, created: 0 };
  let fail = false;
  const app = express();
  app.use(express.json());
  registerBackupRoutes(app, {
    store: { update: async (mutate: (value: State) => unknown) => { if (mutate(state) !== false) calls.writes += 1; } } as unknown as Store,
    currentUser: () => admin,
    backups: {
      status: async () => ({ schedule: state.settings.instanceBackup ?? "weekly", backups: [] }),
      create: async () => { calls.created += 1; if (fail) throw new Error("disk full"); },
    } as unknown as InstanceBackups,
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((error as { status?: number }).status ?? 400).json({ messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const request = (method: string, body?: unknown) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/backups`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { state, calls, request, failNext: () => { fail = true; } };
}

test("the schedule is saved once and an unknown one is refused", async (t) => {
  const { state, calls, request } = await mount(t);
  assert.equal((await (await request("PATCH", { schedule: "daily" })).json() as { schedule: string }).schedule, "daily");
  await request("PATCH", { schedule: "daily" });
  assert.equal(calls.writes, 1, "the same choice again writes nothing");
  assert.equal((await request("PATCH", { schedule: "hourly" })).status, 400);
  assert.equal(state.settings.instanceBackup, "daily");
});

test("an administrator demoted meanwhile changes nothing", async (t) => {
  const { state, request } = await mount(t);
  state.users![0]!.role = "user";
  assert.equal((await request("PATCH", { schedule: "off" })).status, 403);
  assert.equal(state.settings.instanceBackup, undefined);
});

test("a backup asked for is started and answered at once, also when it then fails", async (t) => {
  const { calls, request, failNext } = await mount(t);
  assert.equal((await request("POST")).status, 202);
  failNext();
  assert.equal((await request("POST")).status, 202);
  assert.equal(calls.created, 2);
});
