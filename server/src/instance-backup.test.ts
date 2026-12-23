import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { messageKeyOf } from "./errors.js";
import { BACKUPS_KEPT, InstanceBackups, type BackupSchedule, type InstanceBackupsOptions } from "./instance-backup.js";
import { openAppDatabase, type AppDatabase } from "./storage/app-database.js";

const HOUR = 60 * 60_000;
const migrations = [{ version: 1, statements: ["CREATE TABLE items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)"] }];

interface Setup { dataDir: string; folder: string; database: AppDatabase; backups: InstanceBackups; clock: { now: number }; schedule: { value: BackupSchedule } }

async function setup(t: TestContext, options: Partial<InstanceBackupsOptions> = {}): Promise<Setup> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "instance-backup-"));
  const database = await openAppDatabase({ dataDir, migrations });
  t.after(async () => {
    if (database.state === "open") await database.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await writeFile(path.join(dataDir, "state.json"), "{\"users\":[]}");
  const folder = path.join(dataDir, "backups");
  const clock = { now: Date.parse("2026-12-23T12:00:00Z") };
  const schedule = { value: "weekly" as BackupSchedule };
  const backups = new InstanceBackups({
    dataDir, folder, version: "1.2.3", database,
    schedule: () => schedule.value,
    flush: async () => undefined,
    betweenStateWrites: (work) => work(),
    now: () => clock.now,
    ...options,
  });
  return { dataDir, folder, database, backups, clock, schedule };
}

const present = (file: string) => access(file).then(() => true, () => false);

test("a backup taken while rows are being written holds one whole moment of the database", async (t) => {
  const { database, folder, backups } = await setup(t);
  // Every batch adds two rows, so a copy that mixed two moments would show an odd count.
  const pair = (index: number) => database.batch([
    { sql: "INSERT INTO items (text) VALUES (?)", params: [`${index}-a`.padEnd(2000, "x")] },
    { sql: "INSERT INTO items (text) VALUES (?)", params: [`${index}-b`.padEnd(2000, "x")] },
  ]);
  for (let index = 0; index < 200; index += 1) await pair(index);
  let writing = true;
  let written = 200;
  const writer = (async () => { while (writing) { await pair(written); written += 1; } })();
  const backup = await backups.create();
  writing = false;
  await writer;

  assert.ok(written > 200, "the application kept writing during the copy");
  const copy = new DatabaseSync(path.join(folder, backup.name, "application.sqlite"), { readOnly: true });
  try {
    const count = Number(copy.prepare("SELECT count(*) AS n FROM items").get()?.n);
    assert.ok(count >= 400 && count <= written * 2);
    assert.equal(count % 2, 0);
    assert.equal(copy.prepare("PRAGMA user_version").get()?.user_version, 1);
  } finally { copy.close(); }
  assert.deepEqual((await readdir(path.join(folder, backup.name))).filter((name) => /-(wal|shm|journal)$/.test(name)), []);
});

test("a backup opens as a data folder of its own", async (t) => {
  const { database, folder, backups } = await setup(t);
  await database.run("INSERT INTO items (text) VALUES ('kept')");
  const { name } = await backups.create();
  const restored = await openAppDatabase({ dataDir: path.join(folder, name), migrations });
  try {
    assert.deepEqual((await restored.all<{ text: string }>("SELECT text FROM items")).map((row) => row.text), ["kept"]);
  } finally { await restored.close(); }
});

test("a backup takes what cannot be rebuilt and leaves the caches, the log and itself", async (t) => {
  const { dataDir, folder, backups } = await setup(t);
  const files = ["media-server.key", "library-ops.json", "a-file-added-later.json", "app.log", "app.log.1", "state.json.tmp", "state.json.v1.bak", "state.json.damaged-1",
    "media-server-secrets/one.json", "tracker-secrets/two.json", "avatars/ada.png", "library/episodes.json",
    "images/poster.jpg", "artwork/thumb.jpg", "remote-images/r.jpg", "title-extras/t.json", "migration-backup/state-1.json", "playback/s/1.ts"];
  for (const file of files) {
    await mkdir(path.dirname(path.join(dataDir, file)), { recursive: true });
    await writeFile(path.join(dataDir, file), file);
  }
  const { name, bytes } = await backups.create();
  const root = path.join(folder, name);
  const kept = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")).sort();
  assert.deepEqual(kept, ["a-file-added-later.json", "application.sqlite", "avatars/ada.png", "backup.json", "library-ops.json", "library/episodes.json",
    "media-server-secrets/one.json", "media-server.key", "state.json", "tracker-secrets/two.json"]);
  assert.ok(bytes > 0);
  if (process.platform !== "win32") {
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    for (const file of ["state.json", "media-server.key", "application.sqlite", "backup.json"]) {
      assert.equal((await stat(path.join(root, file))).mode & 0o777, 0o600, file);
    }
  }
});

test("a backup without a database still copies the JSON files", async (t) => {
  const { folder, backups } = await setup(t, { database: undefined });
  const { name } = await backups.create();
  assert.deepEqual((await readdir(path.join(folder, name))).sort(), ["backup.json", "state.json"]);
});

test("what waits in memory is written first, and the state file stands still while it is copied", async (t) => {
  const order: string[] = [];
  const { backups, folder, dataDir } = await setup(t, {
    flush: async () => { order.push("flush"); },
    betweenStateWrites: async (work) => {
      order.push("turn");
      await writeFile(path.join(dataDir, "state.json"), "{\"turn\":true}");
      await work();
      await writeFile(path.join(dataDir, "state.json"), "{\"turn\":false}");
    },
  });
  const { name } = await backups.create();
  assert.deepEqual(order, ["flush", "turn"]);
  assert.equal(await readFile(path.join(folder, name, "state.json"), "utf8"), "{\"turn\":true}");
});

test("a backup that fails leaves nothing under a backup's name, and the older ones stay", async (t) => {
  let fail = false;
  const { backups, folder, clock } = await setup(t, {
    copyDatabase: async (_info, target) => {
      await writeFile(target, "half");
      if (fail) throw new Error("disk full");
    },
  });
  const first = await backups.create();
  fail = true;
  clock.now += HOUR;
  await assert.rejects(backups.create(), /disk full/);
  assert.deepEqual(await readdir(folder), [first.name]);
  const failed = await backups.status();
  assert.equal(failed.failedAt, new Date(clock.now).toISOString());
  fail = false;
  clock.now += HOUR;
  await backups.create();
  assert.equal((await backups.status()).failedAt, undefined);
});

test("a copy cut off by a stopped server is swept by the next one", async (t) => {
  const { backups, folder } = await setup(t);
  await mkdir(path.join(folder, ".partial-old"), { recursive: true });
  const { name } = await backups.create();
  assert.deepEqual(await readdir(folder), [name]);
});

test("stopping the pass ends the copy without calling it a failure", async (t) => {
  const { backups, folder } = await setup(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(backups.create(controller.signal));
  assert.deepEqual(await readdir(folder), []);
  assert.equal((await backups.status()).failedAt, undefined);
});

test("only the newest backups are kept, and nothing else in the folder is touched", async (t) => {
  const { backups, folder, clock } = await setup(t);
  await mkdir(path.join(folder, "my own copy"), { recursive: true });
  const names: string[] = [];
  for (let index = 0; index < BACKUPS_KEPT + 2; index += 1) {
    names.push((await backups.create()).name);
    clock.now += HOUR;
  }
  assert.deepEqual((await backups.list()).map((backup) => backup.name), names.slice(-BACKUPS_KEPT).reverse());
  assert.equal(await present(path.join(folder, "my own copy")), true);
  assert.equal((await readdir(folder)).length, BACKUPS_KEPT + 1);
});

test("the schedule decides when a pass takes a backup", async (t) => {
  const { backups, clock, schedule } = await setup(t);
  const count = async () => (await backups.list()).length;
  schedule.value = "off";
  await backups.runIfDue();
  assert.equal(await count(), 0);
  schedule.value = "weekly";
  await backups.runIfDue();
  assert.equal(await count(), 1);
  clock.now += 6 * 24 * HOUR;
  await backups.runIfDue();
  assert.equal(await count(), 1);
  schedule.value = "daily";
  await backups.runIfDue();
  assert.equal(await count(), 2);
  clock.now += 6 * HOUR;
  await backups.runIfDue();
  assert.equal(await count(), 2);
  clock.now += 15 * HOUR;
  await backups.runIfDue();
  assert.equal(await count(), 3, "a pass a little early still counts, or the time would slip every day");
});

test("a second request joins the backup already running", async (t) => {
  const { backups } = await setup(t);
  const [one, two] = await Promise.all([backups.create(), backups.create()]);
  assert.equal(one.name, two.name);
  assert.equal((await backups.list()).length, 1);
});

test("a disk that is nearly full is refused before anything is written", async (t) => {
  const { backups, folder } = await setup(t, { freeBytes: async () => 10 });
  await assert.rejects(backups.create(), (error) => messageKeyOf(error) === "err.backupSpace");
  assert.deepEqual(await readdir(folder), []);
});
