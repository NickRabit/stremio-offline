import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { messageKeyOf } from "./errors.js";
import { BACKUPS_KEPT, InstanceBackups, SAFETY_COPIES_KEPT, type BackupSchedule, type InstanceBackupsOptions } from "./instance-backup.js";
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
  await mkdir(path.join(folder, ".partial-0123456789ab"), { recursive: true });
  const { name } = await backups.create();
  assert.deepEqual(await readdir(folder), [name]);
});

test("stopping the pass ends the copy without calling it a failure", async (t) => {
  const { backups, folder } = await setup(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(backups.create(controller.signal));
  assert.equal(await present(folder), false);
  assert.equal((await backups.status()).failedAt, undefined);
});

test("the database copy holds the moment the state file was read, not a later one", async (t) => {
  let database: AppDatabase | undefined;
  const { backups, folder, database: opened } = await setup(t, {
    betweenStateWrites: async (work) => {
      await work();
      await database!.run("DELETE FROM items");
    },
  });
  database = opened;
  await database.run("INSERT INTO items (text) VALUES ('of an account removed right after')");
  const { name } = await backups.create();
  const copy = new DatabaseSync(path.join(folder, name, "application.sqlite"), { readOnly: true });
  try { assert.equal(Number(copy.prepare("SELECT count(*) AS n FROM items").get()?.n), 1); } finally { copy.close(); }
});

test("the state file waits for the reading, not for a slow copy", async (t) => {
  const order: string[] = [];
  let finish = () => {};
  const { backups } = await setup(t, {
    betweenStateWrites: async (work) => { await work(); order.push("released"); finish(); },
    copyDatabase: async (_info, target, options) => {
      options?.onSnapshot?.();
      await new Promise<void>((resolve) => { finish = resolve; });
      await writeFile(target, "copy");
      order.push("copied");
    },
  });
  await backups.create();
  assert.deepEqual(order, ["released", "copied"]);
});

test("a backup is refused when what it needs did not reach the disk", async (t) => {
  const unwritten = await setup(t, { flush: async () => { throw new Error("queue not saved"); } });
  await assert.rejects(unwritten.backups.create(), /queue not saved/);
  const stateless = await setup(t);
  await rm(path.join(stateless.dataDir, "state.json"));
  await assert.rejects(stateless.backups.create(), /state\.json is missing/);
  assert.deepEqual(await readdir(stateless.folder), []);
  assert.ok((await stateless.backups.status()).failedAt);
});

test("a backup folder inside a copied one is refused", async (t) => {
  const { dataDir, backups } = await setup(t);
  const inside = new InstanceBackups({ ...(backups as unknown as { options: InstanceBackupsOptions }).options, folder: path.join(dataDir, "library", "backups") });
  await assert.rejects(inside.create(), /must not be inside library/);
  if (process.platform === "win32") return;
  const link = path.join(dataDir, "elsewhere");
  await symlink(path.join(dataDir, "library", "backups"), link);
  const linked = new InstanceBackups({ ...(backups as unknown as { options: InstanceBackupsOptions }).options, folder: link });
  await assert.rejects(linked.create(), /must not be inside library/);
});

test("stopping the server ends a manual backup too", async (t) => {
  const { backups, folder } = await setup(t, {
    copyDatabase: (_info, _target, options) => new Promise((_resolve, reject) => {
      options?.onSnapshot?.();
      if (options?.signal?.aborted) reject(new Error("aborted"));
      options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }),
  });
  const running = assert.rejects(backups.create());
  while (!(await readdir(folder).catch(() => [])).length) await new Promise((resolve) => setImmediate(resolve));
  await backups.stop();
  await running;
  assert.deepEqual(await readdir(folder), []);
  assert.equal((await backups.status()).failedAt, undefined);
});

test("another program's folders are neither listed, pruned nor swept", async (t) => {
  const { backups, folder, clock } = await setup(t);
  const theirs = ["2020-01-01_000000", ".partial-archive"];
  for (const name of theirs) await mkdir(path.join(folder, name), { recursive: true });
  await writeFile(path.join(folder, theirs[0]!, "backup.json"), JSON.stringify({ createdAt: "2020-01-01T00:00:00Z" }));
  for (let index = 0; index <= BACKUPS_KEPT; index += 1) { await backups.create(); clock.now += HOUR; }
  for (const name of theirs) assert.equal(await present(path.join(folder, name)), true, name);
  assert.equal((await backups.list()).length, BACKUPS_KEPT);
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

test("a clock set back neither loses the new backup nor asks for one on every pass", async (t) => {
  const { backups, clock } = await setup(t);
  for (let index = 0; index < BACKUPS_KEPT; index += 1) { await backups.create(); clock.now += HOUR; }
  clock.now -= 30 * 24 * HOUR;
  await backups.runIfDue();
  const taken = (await backups.list()).at(-1)!;
  assert.equal(Date.parse(taken.createdAt), clock.now);
  clock.now += HOUR;
  await backups.runIfDue();
  assert.deepEqual((await backups.list()).at(-1), taken);
  assert.equal((await backups.list()).length, BACKUPS_KEPT);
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

test("scheduled failures and the backup that ends them are announced, a manual or stopped failure is not", async (t) => {
  let broken = true;
  const told: string[] = [];
  const { backups, clock } = await setup(t, {
    freeBytes: async () => broken ? 0 : Number.MAX_SAFE_INTEGER,
    onScheduledFailure: async () => { told.push("failed"); throw new Error("the outbox is full too"); },
    onHealthy: async () => { told.push("healthy"); throw new Error("the outbox is full too"); },
  });
  await assert.rejects(backups.create());
  await assert.rejects(backups.runIfDue(AbortSignal.abort()));
  assert.deepEqual(told, []);
  await assert.rejects(backups.runIfDue(), /free space/);
  broken = false;
  await backups.create();
  assert.deepEqual(told, ["failed", "healthy"]);
  clock.now += 8 * 24 * HOUR;
  broken = true;
  await assert.rejects(backups.runIfDue());
  assert.deepEqual(told, ["failed", "healthy", "failed"]);
});

test("an unreadable folder is a failure only until it can be read again", async (t) => {
  const told: string[] = [];
  const { backups, folder } = await setup(t, {
    onScheduledFailure: async () => { told.push("failed"); },
    onHealthy: async () => { told.push("healthy"); },
  });
  await backups.create();
  await rename(folder, `${folder}-away`);
  await writeFile(folder, "not a folder");
  await assert.rejects(backups.runIfDue());
  assert.ok((await backups.status()).failedAt);
  await rm(folder);
  await rename(`${folder}-away`, folder);
  await backups.runIfDue();
  assert.equal((await backups.status()).failedAt, undefined);
  assert.deepEqual(told, ["healthy", "failed", "healthy"]);
});

test("a backup lists its files, so a restore can tell when one is missing", async (t) => {
  const { dataDir, folder, backups } = await setup(t);
  await mkdir(path.join(dataDir, "library", "deep"), { recursive: true });
  await writeFile(path.join(dataDir, "library", "deep", "one.json"), "one");
  const { name, bytes } = await backups.create();
  const { files } = JSON.parse(await readFile(path.join(folder, name, "backup.json"), "utf8")) as { files: Record<string, { bytes: number; sha256: string }> };
  assert.deepEqual(Object.keys(files).sort(), ["application.sqlite", "library/deep/one.json", "state.json"]);
  assert.deepEqual(files["library/deep/one.json"], { bytes: 3, sha256: "7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed" });
  assert.equal(Object.values(files).reduce((sum, file) => sum + file.bytes, 0), bytes);
});

test("safety copies are kept apart from the ordinary backups and never push out the one being restored", async (t) => {
  let restoring: string | undefined;
  const { backups, clock } = await setup(t, { restoring: () => restoring });
  const ordinary: string[] = [];
  for (let index = 0; index < BACKUPS_KEPT; index += 1) { ordinary.push((await backups.create()).name); clock.now += HOUR; }
  const safety: string[] = [];
  for (let index = 0; index < SAFETY_COPIES_KEPT + 1; index += 1) { safety.push((await backups.createSafetyCopy()).name); clock.now += HOUR; }
  const names = async (before: boolean) => (await backups.list()).filter((backup) => Boolean(backup.beforeRestore) === before).map(({ name }) => name).sort();
  assert.deepEqual(await names(false), ordinary);
  assert.deepEqual(await names(true), safety.slice(1));
  // Going back to the oldest safety copy must not delete it on the way.
  restoring = safety[1]!;
  await backups.createSafetyCopy();
  assert.ok((await names(true)).includes(safety[1]!));
  // Nor may an ordinary backup that was under way when the restore began.
  restoring = ordinary[0]!;
  clock.now += HOUR;
  await backups.create();
  assert.ok((await names(false)).includes(ordinary[0]!));
});

test("a safety copy waits for a running backup, gets a name of its own and does not count for the schedule", async (t) => {
  const { backups, schedule, clock } = await setup(t);
  schedule.value = "daily";
  const running = backups.create();
  const safety = await backups.createSafetyCopy();
  assert.notEqual(safety.name, (await running).name, "two copies made in one second are two folders");
  clock.now += 25 * HOUR;
  await backups.createSafetyCopy();
  await backups.runIfDue();
  assert.equal((await backups.list()).filter((backup) => !backup.beforeRestore).length, 2, "the daily backup is still due");
});

test("the schedule waits while a restore runs", async (t) => {
  let restoring: string | undefined = "2026-12-01_030000";
  const { backups } = await setup(t, { restoring: () => restoring });
  await backups.runIfDue();
  assert.equal((await backups.list()).length, 0);
  restoring = undefined;
  await backups.runIfDue();
  assert.equal((await backups.list()).length, 1);
});
