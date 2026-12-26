import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import express from "express";
import { hashPassword } from "../auth.js";
import { AppError, messageKeyOf } from "../errors.js";
import type { InstanceBackups } from "../instance-backup.js";
import type { BackupTransfer } from "../backup-transfer.js";
import type { InstanceRestores } from "../instance-restore.js";
import type { State, Store } from "../store.js";
import type { UserRecord } from "../users.js";
import { TOTP_STEP_SECONDS, totpAt } from "../totp.js";
import { registerBackupRoutes } from "./backups.js";

async function mount(t: TestContext, uploadIdleMs?: number) {
  const admin = { id: "usr_1", username: "ada", role: "admin", secret: "s", passwordHash: await hashPassword("right") } as UserRecord;
  const state = { users: [{ ...admin }], settings: {} } as unknown as State;
  const calls = { writes: 0, created: 0, restored: [] as string[], verified: 0, slow: 0, tickets: [] as string[][], received: [] as Array<[string, number]> };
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
    restores: {
      status: async () => (calls.restored.length ? { restore: { name: calls.restored[0], step: "checking" } } : {}),
      get active() { return calls.restored.length > 0; },
      checkWithin: async (name: string) => { if (calls.slow-- > 0) return undefined; if (name !== "one") throw new AppError("Gone.", "err.backupGone", 404); return { name, sameServer: true }; },
      start: async (name: string) => { calls.restored.push(name); },
    } as unknown as InstanceRestores,
    uploadIdleMs,
    currentSession: () => ({ sid: "sid" }) as never,
    transfer: {
      ticketFor: async (...given: string[]) => { calls.tickets.push(given); return { id: "t1", filename: "x.sobackup" }; },
      open: async (id: string, sid: string) => {
        if (id !== "t1" || sid !== "sid") throw new AppError("Expired.", "err.downloadTicketExpired", 404);
        return { filename: "x.sobackup", bytes: 6, content: (async function* () { yield Buffer.from("abc"); if (fail) throw new Error("gone"); yield Buffer.from("def"); })() };
      },
      receive: async (file: AsyncIterable<Buffer>, password: string) => {
        let bytes = 0;
        for await (const piece of file) { bytes += piece.length; if (password === "wrong") throw new AppError("Wrong.", "err.backupPasswordWrong", 400); }
        calls.received.push([password, bytes]);
      },
    } as unknown as BackupTransfer,
    verifyAccount: async (_id, verify) => { calls.verified += 1; await verify(); },
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((error as { status?: number }).status ?? 400).json({ messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const request = (method: string, body?: unknown, place = "") => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/backups${place}`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const upload = (password: string, bytes: number) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/backups/upload`, {
    method: "POST", headers: { "content-type": "application/octet-stream" }, body: Buffer.concat([Buffer.from([0, password.length]), Buffer.from(password), Buffer.alloc(bytes)]),
  });
  return { admin, state, calls, request, port: () => (server.address() as AddressInfo).port, upload, failNext: () => { fail = true; } };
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

test("a backup is checked by its name", async (t) => {
  const { request } = await mount(t);
  assert.deepEqual(await (await request("POST", {}, "/one/check")).json(), { name: "one", sameServer: true });
  assert.equal((await request("POST", {}, "/two/check")).status, 404);
});

test("a check that takes long answers before a proxy gives up, to be asked again", async (t) => {
  const { calls, request } = await mount(t);
  calls.slow = 1;
  const answer = await request("POST", {}, "/one/check");
  assert.equal(answer.status, 202);
  assert.deepEqual(await answer.json(), { pending: true });
  assert.equal((await request("POST", {}, "/one/check")).status, 200);
});

test("no backup is started while a restore runs", async (t) => {
  const { calls, request } = await mount(t);
  calls.restored.push("one");
  assert.equal((await request("POST")).status, 409);
  assert.equal(calls.created, 0);
});

test("a restore asks for the password of whoever is signed in", async (t) => {
  const { calls, state, request } = await mount(t);
  for (const body of [{}, { currentPassword: "wrong" }, { currentPassword: 1 }]) {
    const answer = await request("POST", body, "/one/restore");
    assert.equal((await answer.json() as { messageKey: string }).messageKey, "err.wrongCurrentPassword");
  }
  assert.equal(calls.verified, 3, "wrong passwords count towards the limit of attempts");
  state.users![0]!.role = "user";
  assert.equal((await request("POST", { currentPassword: "right" }, "/one/restore")).status, 403);
  assert.deepEqual(calls.restored, []);
  state.users![0]!.role = "admin";
  const answer = await request("POST", { currentPassword: "right" }, "/one/restore");
  assert.equal(answer.status, 202);
  assert.deepEqual((await answer.json() as { restore: unknown }).restore, { name: "one", step: "checking" });
  assert.equal(calls.writes, 0);
});

test("an account with two-factor sign-in needs a code as well, and each code works once", async (t) => {
  const { calls, state, request } = await mount(t);
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  state.users![0]!.twoFactor = { enabledAt: "2026-01-01T00:00:00.000Z", apps: [{ id: "a", name: "", secret, addedAt: "2026-01-01T00:00:00.000Z", lastStep: -1 }], recovery: [] };
  const ask = async (code?: string) => {
    const answer = await request("POST", { currentPassword: "right", ...(code ? { code } : {}) }, "/one/restore");
    return answer.status === 202 ? "restored" : (await answer.json() as { messageKey: string }).messageKey;
  };
  assert.equal(await ask(), "err.codeRequired");
  const code = totpAt(secret, Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS));
  assert.equal(await ask(code === "000000" ? "000001" : "000000"), "err.badCode");
  assert.equal(await ask(code), "restored");
  assert.equal(await ask(code), "err.badCode");
  assert.equal(calls.restored.length, 1);
});

test("a download asks for the account's password and one for the file, and answers with a link", async (t) => {
  const { calls, request } = await mount(t);
  assert.equal((await request("POST", { currentPassword: "right", filePassword: "short" }, "/one/download")).status, 400);
  assert.equal((await request("POST", { currentPassword: "wrong", filePassword: "long enough" }, "/one/download")).status, 400);
  assert.deepEqual(calls.tickets, []);
  const answer = await request("POST", { currentPassword: "right", filePassword: "long enough" }, "/one/download");
  assert.equal(answer.status, 201);
  assert.deepEqual(await answer.json(), { url: "/api/backups/files/t1", filename: "x.sobackup" });
  assert.deepEqual(calls.tickets, [["one", "sid", "long enough"]]);
});

test("the file is an attachment nobody caches, and one that breaks off does not look whole", async (t) => {
  const { request, failNext } = await mount(t);
  const answer = await request("GET", undefined, "/files/t1");
  assert.equal(answer.headers.get("content-disposition"), 'attachment; filename="x.sobackup"');
  assert.equal(answer.headers.get("content-length"), "6");
  assert.equal(answer.headers.get("cache-control"), "private, no-store");
  assert.equal(await answer.text(), "abcdef");
  assert.equal((await request("GET", undefined, "/files/t2")).status, 404);
  failNext();
  await assert.rejects(request("GET", undefined, "/files/t1").then((broken) => broken.text()));
});

test("an upload is read as it comes, and a refused one is still answered", async (t) => {
  const { calls, upload } = await mount(t);
  assert.equal((await upload("good one", 5_000_000)).status, 201);
  assert.deepEqual(calls.received, [["good one", 5_000_000]]);
  const refused = await upload("wrong", 20_000_000);
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { messageKey: "err.backupPasswordWrong" });
  assert.equal((await upload("", 10)).status, 400);
});

test("an upload that went silent is ended, so the next one gets its turn", async (t) => {
  const { port } = await mount(t, 100);
  const socket = connect(port(), "127.0.0.1");
  t.after(() => socket.destroy());
  socket.on("error", () => undefined);
  socket.write("POST /api/backups/upload HTTP/1.1\r\nhost: x\r\ncontent-type: application/octet-stream\r\ncontent-length: 1000000\r\n\r\n");
  socket.write(Buffer.concat([Buffer.from([0, 4]), Buffer.from("good"), Buffer.alloc(1000)]));
  await once(socket, "close");
});
