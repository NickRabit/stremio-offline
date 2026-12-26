import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { messageKeyOf } from "./errors.js";
import { InstanceBackups } from "./instance-backup.js";
import { InstanceRestores, isNewerVersion, type InstanceRestoresOptions } from "./instance-restore.js";
import { applyPendingRestore, readRestoreResult, restorePaths } from "./restore-swap.js";
import { openAppDatabase } from "./storage/app-database.js";
import type { State } from "./store.js";

const migrations = [
  { version: 1, statements: ["CREATE TABLE items (text TEXT NOT NULL)", "CREATE TABLE tracker_outbox (id TEXT)", "CREATE TABLE notification_destinations (id TEXT)", "CREATE TABLE notification_deliveries (id TEXT, state TEXT)", "CREATE TABLE notification_prefs (owner TEXT, data TEXT)", "CREATE TABLE personal_rows (domain TEXT, data TEXT)"] },
];
const user = (id: string, extra: object = {}) => ({ id, username: id, role: "admin", passwordHash: "x", secret: "x", ...extra });
const text = (users: object[], extra: object = {}) => JSON.stringify({ schemaVersion: 3, users, settings: {}, userData: {}, ...extra });

async function setup(t: TestContext, options: Partial<InstanceRestoresOptions> = {}, backupFolder?: (dataDir: string) => string) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "instance-restore-"));
  const database = await openAppDatabase({ dataDir, migrations });
  t.after(async () => {
    if (database.state === "open") await database.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const statePath = path.join(dataDir, "state.json");
  await writeFile(statePath, text([user("ada"), user("bob")]));
  await mkdir(path.join(dataDir, "library"));
  await writeFile(path.join(dataDir, "library", "lib_1.json"), "then");
  await database.run("INSERT INTO items VALUES ('then')");
  await database.run("INSERT INTO tracker_outbox VALUES ('waiting')");
  await database.run("INSERT INTO notification_destinations VALUES ('kept'), ('gone')");
  await database.run("INSERT INTO notification_deliveries VALUES ('1', 'waiting'), ('2', 'sent')");
  await database.run("INSERT INTO notification_prefs VALUES ('ada', '{\"releaseSince\":\"2026-01-01T00:00:00.000Z\",\"quiet\":1}'), ('bob', '{}')");
  await database.run("INSERT INTO personal_rows VALUES ('remoteMedia', '{\"watched\":true,\"unsent\":{\"watched\":\"x\"}}'), ('progress', '{\"unsent\":1}')");
  const folder = backupFolder?.(dataDir) ?? path.join(dataDir, "backups");
  const clock = { now: Date.parse("2026-12-20T12:00:00Z") };
  const backups = new InstanceBackups({
    dataDir, folder, version: "1.2.3", database, schedule: () => "weekly", flush: async () => undefined, betweenStateWrites: (work) => work(), now: () => clock.now,
  });
  const { name } = await backups.create();
  clock.now += 24 * 60 * 60_000;
  await writeFile(statePath, text([user("ada"), user("new")]));
  await writeFile(path.join(dataDir, "library", "lib_1.json"), "now");
  await database.run("UPDATE items SET text = 'now'");
  const restarted = { count: 0 };
  let ended!: () => void;
  const restart = new Promise<void>((resolve) => { ended = resolve; });
  const restores = new InstanceRestores({
    dataDir, backups, version: "1.2.3", databaseSchema: 1, stateSchema: 3, keyFile: path.join(dataDir, "media-server.key"),
    users: () => [user("ada"), user("new")] as unknown as NonNullable<State["users"]>,
    libraryBusy: () => false, destinations: async () => ["kept"], restart: () => { restarted.count += 1; ended(); },
    ...options,
  });
  /** Rewrites the manifest of the backup, as another version would have made it. */
  const manifest = async (change: (value: Record<string, unknown>) => void) => {
    const file = path.join(folder, name, "backup.json");
    const value = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    change(value);
    await writeFile(file, JSON.stringify(value));
  };
  const failure = async () => {
    for (;;) {
      const status = await restores.status();
      if (!status.restore) return status.restoreFailed;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { dataDir, database, folder, name, backups, restores, restart, restarted, manifest, failure, backup: path.join(folder, name) };
}

const refused = (work: Promise<unknown>, key: string, message?: string) => assert.rejects(work, (error) => { assert.equal(messageKeyOf(error), key, message); return true; });

/** Nothing is prepared, nothing restarts and today's files are what they were. */
async function assertUntouched({ dataDir, restarted }: { dataDir: string; restarted: { count: number } }) {
  assert.equal(restarted.count, 0);
  assert.deepEqual(await readdir(restorePaths(dataDir).folder).catch(() => []), []);
  assert.equal(await readFile(path.join(dataDir, "library", "lib_1.json"), "utf8"), "now");
}

test("versions are compared by their numbers", () => {
  assert.equal(isNewerVersion("0.10.0", "0.9.9"), true);
  assert.equal(isNewerVersion("0.9.9", "0.10.0"), false);
  assert.equal(isNewerVersion("1.0.0", "1.0.0"), false);
  assert.equal(isNewerVersion("dev", "1.0.0"), false);
});

test("the check says what a restore does to the accounts and changes nothing", async (t) => {
  const env = await setup(t);
  const preview = await env.restores.check(env.name);
  assert.equal(preview.sameServer, true);
  assert.deepEqual([preview.returning, preview.newer, preview.administrators, preview.signInsLost], [["bob"], ["new"], [], false]);
  await assertUntouched(env);
});

test("a restore saves today's data, prepares the backup and the next start runs on it", async (t) => {
  const env = await setup(t);
  await env.restores.start(env.name);
  await env.restart;
  assert.equal((await env.restores.status()).restore?.step, "restarting");
  const [safety, original] = await env.backups.list();
  assert.equal(safety!.beforeRestore, true);
  assert.equal(original!.name, env.name);
  assert.equal(await readFile(path.join(env.folder, safety!.name, "library", "lib_1.json"), "utf8"), "now");
  assert.equal(await readFile(path.join(env.dataDir, "library", "lib_1.json"), "utf8"), "now", "the running server still has its own files");
  await env.database.close();

  await (await applyPendingRestore(env.dataDir))!.confirm();
  assert.equal((await readRestoreResult(env.dataDir))?.safetyCopy, safety!.name);
  assert.equal(await readFile(path.join(env.dataDir, "library", "lib_1.json"), "utf8"), "then");
  const database = new DatabaseSync(path.join(env.dataDir, "application.sqlite"), { readOnly: true });
  try {
    const column = (sql: string) => database.prepare(sql).all().map((row) => Object.values(row)[0]);
    assert.deepEqual(column("SELECT text FROM items"), ["then"]);
    assert.deepEqual(column("SELECT id FROM tracker_outbox"), [], "what waited to be sent then was sent long ago");
    assert.deepEqual(column("SELECT id FROM notification_destinations"), ["kept"]);
    assert.deepEqual(column("SELECT id FROM notification_deliveries"), ["2"]);
    assert.deepEqual(column("SELECT data FROM personal_rows"), ['{"watched":true}', '{"unsent":1}'], "nor does an old mark overwrite what the media server has now");
    const [ada, bob] = column("SELECT data FROM notification_prefs").map((data) => JSON.parse(String(data)) as { releaseSince?: string; quiet?: number });
    assert.ok(Date.parse(ada!.releaseSince!) > Date.now() - 60_000, "an episode announced since is not announced again");
    assert.equal(ada!.quiet, 1);
    assert.deepEqual(bob, {}, "somebody who wants no announcements gets none");
  } finally { database.close(); }
  const backup = new DatabaseSync(path.join(env.backup, "application.sqlite"), { readOnly: true });
  try { assert.equal(backup.prepare("SELECT count(*) AS n FROM tracker_outbox").get()?.n, 1, "the backup itself stays as it was made"); } finally { backup.close(); }
});

test("a long check goes on between two questions and answers whoever asks next", async (t) => {
  const env = await setup(t);
  assert.equal(await env.restores.checkWithin(env.name, 0), undefined);
  assert.equal((await env.restores.checkWithin(env.name, 60_000))?.name, env.name);
  await rm(path.join(env.backup, "state.json"));
  await refused(env.restores.checkWithin(env.name, 60_000), "err.backupDamaged", "an answer already given is not given again");
});

test("a backup of a newer version is refused by its version, its database and its state", async (t) => {
  const env = await setup(t);
  await env.manifest((value) => { value.version = "1.3.0"; });
  await refused(env.restores.check(env.name), "err.backupNewer");
  await env.manifest((value) => { value.version = "1.2.3"; value.schemaVersion = 2; });
  await refused(env.restores.check(env.name), "err.backupNewer");
  // Made by hand from newer files: the manifest says nothing, the files do.
  await env.manifest((value) => { delete value.schemaVersion; delete value.files; });
  const database = new DatabaseSync(path.join(env.backup, "application.sqlite"));
  database.exec("PRAGMA user_version = 2");
  database.close();
  await refused(env.restores.check(env.name), "err.backupNewer");
  await rm(path.join(env.backup, "application.sqlite"));
  await writeFile(path.join(env.backup, "state.json"), text([user("ada")], { schemaVersion: 4 }));
  await refused(env.restores.check(env.name), "err.backupNewer");
});

test("a backup of an older version is accepted, also one without the list of files", async (t) => {
  const env = await setup(t);
  await env.manifest((value) => { value.version = "1.0.0"; delete value.files; });
  assert.equal((await env.restores.check(env.name)).version, "1.0.0");
  await env.restores.start(env.name);
  await env.restart;
});

test("a damaged or incomplete backup is refused, whatever is wrong with it", async (t) => {
  const spoils: Array<[string, (folder: string, manifest: (change: (value: Record<string, unknown>) => void) => Promise<void>) => Promise<unknown>]> = [
    ["a file is gone", (folder) => rm(path.join(folder, "library", "lib_1.json"))],
    ["a file changed without changing its size", (folder) => writeFile(path.join(folder, "library", "lib_1.json"), "THEN")],
    ["the database is cut short", async (folder, manifest) => {
      await manifest((value) => { delete value.files; });
      const file = path.join(folder, "application.sqlite");
      await writeFile(file, (await readFile(file)).subarray(0, 6000));
    }],
    ["the database is something else", async (folder, manifest) => { await manifest((value) => { delete value.files; }); await writeFile(path.join(folder, "application.sqlite"), "x".repeat(9000)); }],
    ["the database is gone", async (folder, manifest) => { await manifest((value) => { delete value.files; }); await rm(path.join(folder, "application.sqlite")); }],
    ["the state is gone", async (folder, manifest) => { await manifest((value) => { delete value.files; }); await rm(path.join(folder, "state.json")); }],
    ["the state is not JSON", async (folder, manifest) => { await manifest((value) => { delete value.files; }); await writeFile(path.join(folder, "state.json"), "{\"users\":["); }],
    ["the state has no accounts", async (folder, manifest) => { await manifest((value) => { delete value.files; }); await writeFile(path.join(folder, "state.json"), "{}"); }],
  ];
  for (const [what, spoil] of spoils) {
    await t.test(what, async (inner) => {
      const env = await setup(inner);
      await spoil(env.backup, env.manifest);
      await refused(env.restores.check(env.name), "err.backupDamaged", what);
      await env.restores.start(env.name);
      assert.equal((await env.failure())?.messageKey, "err.backupDamaged");
      await assertUntouched(env);
      assert.equal((await env.backups.list()).length, 1, "no safety copy is taken for a backup that cannot be used");
    });
  }
});

test("a disk without room for the backup and the safety copy is refused before anything is written", async (t) => {
  const env = await setup(t, { freeBytes: async () => 1000 });
  await env.restores.start(env.name);
  assert.equal((await env.failure())?.messageKey, "err.restoreSpace");
  await assertUntouched(env);
  assert.equal((await env.backups.list()).length, 1);
});

test("a restore waits for no change in a library: it is refused", async (t) => {
  const env = await setup(t, { libraryBusy: () => true });
  await refused(env.restores.start(env.name), "err.restoreLibraryBusy");
  assert.equal(env.restores.active, false);
  let asked = 0;
  const late = await setup(t, { libraryBusy: () => asked++ > 0 });
  await late.restores.start(late.name);
  assert.equal((await late.failure())?.messageKey, "err.restoreLibraryBusy", "a change started while the copy was made counts too");
  await assertUntouched(late);
});

test("a name that is not one of the backups leads nowhere", async (t) => {
  const env = await setup(t);
  for (const name of ["2020-01-01_000000", "..", "../backups", `${env.name}/library`]) {
    await refused(env.restores.check(name), "err.backupGone", name);
    await refused(env.restores.start(name), "err.backupGone", name);
  }
});

test("one restore runs at a time, and one that failed can be tried again", async (t) => {
  let allowed = false;
  const env = await setup(t, { destinations: async () => { if (!allowed) throw new Error("the disk is gone"); return []; } });
  const first = env.restores.start(env.name);
  await refused(env.restores.start(env.name), "err.restoreRunning");
  await first;
  assert.equal((await env.failure())?.error, "the disk is gone");
  await assertUntouched(env);
  allowed = true;
  await env.restores.start(env.name);
  assert.equal((await env.restores.status()).restoreFailed, undefined);
  await env.restart;
});

test("a folder that is a link cannot be swapped and says which one it is", { skip: process.platform === "win32" }, async (t) => {
  const env = await setup(t);
  const elsewhere = await mkdtemp(path.join(tmpdir(), "elsewhere-"));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await cp(path.join(env.dataDir, "library"), elsewhere, { recursive: true });
  await rm(path.join(env.dataDir, "library"), { recursive: true });
  await symlink(elsewhere, path.join(env.dataDir, "library"));
  await env.restores.start(env.name);
  assert.equal((await env.failure())?.messageKey, "err.restoreLayout");
  await assertUntouched(env);
});

test("a backup of another server names its administrators, and one without any is refused", async (t) => {
  const env = await setup(t, { users: () => [user("eve")] as unknown as NonNullable<State["users"]> });
  const preview = await env.restores.check(env.name);
  assert.equal(preview.sameServer, false);
  assert.deepEqual([preview.administrators, preview.returning, preview.newer], [["ada", "bob"], [], []]);
  await env.manifest((value) => { delete value.files; });
  await writeFile(path.join(env.backup, "state.json"), text([user("ada", { disabled: true }), user("bob", { role: "user" })]));
  await refused(env.restores.check(env.name), "err.restoreNoAdmin");
});

test("sign-ins that the key in place cannot open are announced", async (t) => {
  const env = await setup(t);
  await env.manifest((value) => { delete value.files; });
  await mkdir(path.join(env.backup, "tracker-secrets"));
  await writeFile(path.join(env.backup, "tracker-secrets", "one.json"), "sealed");
  assert.equal((await env.restores.check(env.name)).signInsLost, true, "there is no key at all");
  await writeFile(path.join(env.dataDir, "media-server.key"), "key");
  assert.equal((await env.restores.check(env.name)).signInsLost, false);
});

test("a backup folder outside the data folder works the same, and the backup stays there", async (t) => {
  const outside = await mkdtemp(path.join(tmpdir(), "backups-elsewhere-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const env = await setup(t, {}, () => outside);
  await env.restores.start(env.name);
  await env.restart;
  await env.database.close();
  await (await applyPendingRestore(env.dataDir))!.confirm();
  assert.equal(await readFile(path.join(env.dataDir, "library", "lib_1.json"), "utf8"), "then");
  assert.ok((await stat(path.join(outside, env.name, "state.json"))).size > 0);
});

test("a file nobody listed stays out, and what a crashed attempt left is cleared first", async (t) => {
  const env = await setup(t);
  await writeFile(path.join(env.backup, "library", "added-later.json"), "x");
  const at = restorePaths(env.dataDir);
  await mkdir(at.previous, { recursive: true });
  await writeFile(path.join(at.previous, "old.json"), "x");
  await env.restores.start(env.name);
  await env.restart;
  assert.deepEqual(await readdir(at.folder), ["incoming", "plan.json"]);
  assert.deepEqual(await readdir(path.join(at.incoming, "library")), ["lib_1.json"]);
});
