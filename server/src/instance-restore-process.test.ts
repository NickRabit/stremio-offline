import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { InstanceBackup } from "./instance-backup.js";
import type { RestoreStatus } from "./instance-restore.js";
import { RESTART_EXIT_CODE } from "./server-shutdown.js";
import { spawnServer, type SpawnedServer } from "./test-server.js";

/** The whole way in real processes: the server ends itself, and another one on the same data
 *  folder has to finish what the first one planned. */

type Status = RestoreStatus & { running: boolean; backups: InstanceBackup[] };
const PASSWORD = "restore-password";

async function open(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "restore-process-"));
  const dataDir = path.join(root, "data");
  await mkdir(dataDir);
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ addons: [], defaultsInstalled: true }));
  let server: SpawnedServer | undefined;
  t.after(async () => { await server?.stop(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const boot = async () => {
    server = await spawnServer({ DATA_DIR: dataDir, DOWNLOAD_DIR: path.join(root, "downloads"), LIBRARY_AUTO_SCAN: "0", ADDON_AUTO_REFRESH: "0", BACKUP_DIR: "" });
    return server;
  };
  const call = async <T>(method: string, place: string, body?: unknown, cookie = "") => {
    const answer = await fetch(`${server!.base}/api${place}`, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await answer.text();
    return { status: answer.status, cookie: answer.headers.getSetCookie()[0]?.split(";")[0] ?? "", body: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : undefined) as T };
  };
  const signIn = async (username: string, password: string) => call("POST", "/auth/login", { username, password });
  const backUp = async (cookie: string) => {
    await call("POST", "/backups", {}, cookie);
    for (;;) {
      const { body } = await call<Status>("GET", "/backups", undefined, cookie);
      if (!body.running && body.backups.length) return body.backups[0]!.name;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  /** Asks for the restore and waits for the process to end itself. */
  const restore = async (name: string, cookie: string) => {
    const ended = new Promise<number | null>((resolve) => server!.child.once("exit", resolve));
    const answer = await call("POST", `/backups/${name}/restore`, { currentPassword: PASSWORD }, cookie);
    assert.equal(answer.status, 202, server!.log());
    assert.equal(await ended, RESTART_EXIT_CODE, server!.log());
  };
  const setup = async () => {
    await boot();
    const { cookie } = await call("POST", "/auth/setup", { username: "ada", password: PASSWORD });
    return cookie;
  };
  return { dataDir, boot: Object.assign(boot, { current: () => server! }), call, signIn, backUp, restore, setup };
}

test("a backup, a change, a restore: the old state is back, the accounts are today's, and the way back works", async (t) => {
  const { boot, call, signIn, backUp, restore, setup } = await open(t);
  const cookie = await setup();
  const scheduleOf = async (as: string) => (await call<{ schedule: string }>("GET", "/backups", undefined, as)).body.schedule;
  assert.equal((await call("POST", "/users", { username: "leaver", password: "leaver-password", role: "user" }, cookie)).status, 201);
  await call("PATCH", "/backups", { schedule: "daily" }, cookie);
  const name = await backUp(cookie);

  await call("PATCH", "/backups", { schedule: "off" }, cookie);
  const users = (await call<Array<{ id: string; username: string }>>("GET", "/users", undefined, cookie)).body;
  assert.ok((await call("DELETE", `/users/${users.find(({ username }) => username === "leaver")!.id}`, undefined, cookie)).status < 300);
  assert.equal((await call("POST", "/users", { username: "newcomer", password: "newcomer-password", role: "user" }, cookie)).status, 201);
  const later = (await signIn("newcomer", "newcomer-password")).cookie;

  assert.equal((await call("POST", `/backups/${name}/restore`, { currentPassword: "wrong" }, cookie)).status, 400);
  assert.equal((await call("POST", `/backups/${name}/restore`, { currentPassword: PASSWORD }, later)).status, 403);
  assert.equal((await call("POST", `/backups/${name}/check`, {})).status, 401);
  const preview = (await call<{ returning: string[]; newer: string[] }>("POST", `/backups/${name}/check`, {}, cookie)).body;
  assert.deepEqual([preview.returning, preview.newer], [["leaver"], ["newcomer"]]);

  await restore(name, cookie);
  await boot();
  assert.equal(await scheduleOf(cookie), "daily", "the settings are those of the backup and the session still works");
  assert.equal((await call("GET", "/auth/me", undefined, later)).status, 200, "so does one signed in after the backup");
  assert.notEqual((await signIn("leaver", "leaver-password")).status, 200, "an account deleted since does not get back in");
  const after = (await call<Status>("GET", "/backups", undefined, cookie)).body;
  assert.equal(after.lastRestore?.outcome, "restored");
  assert.equal(after.lastRestore?.backup.name, name);
  const safety = after.backups.find((backup) => backup.beforeRestore)!;
  assert.equal(safety.name, after.lastRestore?.safetyCopy);

  await restore(safety.name, cookie);
  await boot();
  assert.equal(await scheduleOf(cookie), "off", "the safety copy brings back what the restore replaced");
});

test("a backup the server cannot start with is taken back by the next start", async (t) => {
  const { dataDir, boot, call, backUp, restore, setup } = await open(t);
  const cookie = await setup();
  await call("PATCH", "/backups", { schedule: "daily" }, cookie);
  const name = await backUp(cookie);
  await call("PATCH", "/backups", { schedule: "off" }, cookie);
  // Sound as a file, but its migrations have run already although it says they have not.
  const folder = path.join(dataDir, "backups", name);
  const database = new DatabaseSync(path.join(folder, "application.sqlite"));
  database.exec("PRAGMA user_version = 1");
  database.close();
  const manifest = JSON.parse(await readFile(path.join(folder, "backup.json"), "utf8")) as Record<string, unknown>;
  delete manifest.files;
  await writeFile(path.join(folder, "backup.json"), JSON.stringify(manifest));

  await restore(name, cookie);
  await assert.rejects(boot(), /The server exited with/);
  await boot();
  const { body } = await call<Status & { schedule: string }>("GET", "/backups", undefined, cookie);
  assert.equal(body.schedule, "off", "today's data is back");
  assert.equal(body.lastRestore?.outcome, "rolledBack");
  assert.match(body.lastRestore?.reason ?? "", /already exists|migration/i);
  assert.deepEqual(await readdir(path.join(dataDir, ".restore")), ["result.json"]);
});

test("a server that cannot finish starting on the backup ends itself, so that something can start it again", async (t) => {
  const { dataDir, boot, call, backUp, restore, setup } = await open(t);
  const cookie = await setup();
  const name = await backUp(cookie);
  await call("PATCH", "/backups", { schedule: "off" }, cookie);
  // Every store loads; only what the server does right before it listens fails.
  const folder = path.join(dataDir, "backups", name);
  const database = new DatabaseSync(path.join(folder, "application.sqlite"));
  database.exec("ALTER TABLE notification_deliveries RENAME COLUMN updated_at TO changed_at");
  database.close();
  const manifest = JSON.parse(await readFile(path.join(folder, "backup.json"), "utf8")) as Record<string, unknown>;
  delete manifest.files;
  await writeFile(path.join(folder, "backup.json"), JSON.stringify(manifest));

  await restore(name, cookie);
  await assert.rejects(boot(), /The server exited with/);
  await boot();
  const { body } = await call<Status & { schedule: string }>("GET", "/backups", undefined, cookie);
  assert.equal(body.schedule, "off");
  assert.equal(body.lastRestore?.outcome, "rolledBack");
  assert.match(body.lastRestore?.reason ?? "", /updated_at/);
});

test("a backup downloaded from one server is uploaded to a new one and restored there", async (t) => {
  const old = await open(t);
  const cookie = await old.setup();
  await old.call("PATCH", "/backups", { schedule: "daily" }, cookie);
  const name = await old.backUp(cookie);
  const link = await old.call<{ url: string }>("POST", `/backups/${name}/download`, { currentPassword: PASSWORD, filePassword: "for the file" }, cookie);
  assert.equal(link.status, 201);
  const place = link.body.url.slice("/api".length);
  assert.equal((await old.call("GET", place)).status, 401);
  const { base } = old.boot.current();
  const file = Buffer.from(await (await fetch(`${base}/api${place}`, { headers: { cookie } })).arrayBuffer());

  const fresh = await open(t);
  await fresh.boot();
  const { cookie: eve } = await fresh.call("POST", "/auth/setup", { username: "eve", password: PASSWORD });
  const upload = async (password: string) => fetch(`${fresh.boot.current().base}/api/backups/upload`, {
    method: "POST", headers: { cookie: eve, "content-type": "application/octet-stream" }, body: Buffer.concat([Buffer.from([0, password.length]), Buffer.from(password), file]),
  });
  assert.equal((await upload("not that one")).status, 400);
  const answer = await upload("for the file");
  assert.equal(answer.status, 201);
  const [added] = (await answer.json() as Status).backups;
  assert.equal(added!.uploaded, true);
  await fresh.restore(added!.name, eve);
  await fresh.boot();
  assert.equal((await fresh.call("GET", "/auth/me", undefined, eve)).status, 401, "its own account is gone");
  const ada = (await fresh.signIn("ada", PASSWORD)).cookie;
  assert.equal((await fresh.call<{ schedule: string }>("GET", "/backups", undefined, ada)).body.schedule, "daily");
});
