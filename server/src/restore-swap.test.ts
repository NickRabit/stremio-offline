import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { applyPendingRestore, planRestore, readRestoreResult, restorePaths, type SwapIo } from "./restore-swap.js";
import type { State } from "./store.js";

// Every start that "dies" here leaves its listeners behind; a real one takes them along.
process.setMaxListeners(0);

const user = (id: string, extra: object = {}) => ({ id, username: id, role: "admin", passwordHash: `hash-${id}`, secret: `secret-${id}`, ...extra });
const state = (label: string, users: object[] = [user("ada")]) => ({ schemaVersion: 3, users, settings: { label }, userData: {} }) as unknown as State;

const TODAY: Record<string, string> = {
  "application.sqlite": "today's database",
  "application.sqlite-wal": "today's log",
  "application.sqlite-shm": "today's shared memory",
  "state.json": JSON.stringify(state("today", [user("ada", { passwordHash: "changed since" }), user("new")])),
  "push.json": "made since the backup",
  "library/lib_1.json": "today's library",
  "library/lib_2.json": "a library made since",
  "avatars/ada.jpg": "today's picture",
  "media-server-secrets/one": "today's secret",
  "media-server.key": "today's key",
  "library-ops.json": "today's file changes",
  "remote-moves.json": "today's remote moves",
  "library-rename-intents/one.json": "today's rename",
  "library-scan.json": "today's scan",
  "playback-handover.json": "who is watching",
  "device-tickets.json": "who is saving a film",
  "images/poster.jpg": "a cached picture",
  "app.log": "today's log",
  "state.json.bak": "an old copy",
};
const BACKUP: Record<string, string> = {
  "application.sqlite": "the backup's database",
  "state.json": JSON.stringify(state("backup")),
  "devices.json": "the backup's devices",
  "library/lib_1.json": "the backup's library",
  "avatars/ada.jpg": "the backup's picture",
  "media-server-secrets/two": "the backup's secret",
};

async function put(folder: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await writeFile(path.join(folder, name), text);
  }
}

/** Every file of the data folder but the restore's own. */
async function held(folder: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(folder, file).split(path.sep).join("/");
    if (!name.startsWith(".restore/")) found[name] = await readFile(file, "utf8");
  }
  return found;
}

async function planned(t: TestContext, backup = BACKUP) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "restore-swap-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const at = restorePaths(dataDir);
  await put(dataDir, TODAY);
  await put(at.incoming, backup);
  await planRestore(dataDir, {
    backup: { name: "2026-12-01_030000", createdAt: "2026-12-01T03:00:00.000Z", version: "0.9.0" },
    safetyCopy: "2026-12-26_120000",
    files: Object.fromEntries(Object.entries(backup).map(([name, text]) => [name, Buffer.byteLength(text)])),
  });
  return { dataDir, at };
}

/** Not even a dot folder's content is left, apart from the note about how it went. */
const leftovers = async (dataDir: string) => (await readdir(restorePaths(dataDir).folder)).sort();

async function assertRestored(dataDir: string, message?: string) {
  const files = await held(dataDir);
  const { "state.json": merged, ...rest } = files;
  assert.deepEqual(rest, {
    "application.sqlite": "the backup's database",
    "devices.json": "the backup's devices",
    "library/lib_1.json": "the backup's library",
    "avatars/ada.jpg": "today's picture",
    "media-server-secrets/two": "the backup's secret",
    "media-server.key": "today's key",
    "library-ops.json": "today's file changes",
  "remote-moves.json": "today's remote moves",
    "library-rename-intents/one.json": "today's rename",
    "images/poster.jpg": "a cached picture",
    "app.log": "today's log",
    "state.json.bak": "an old copy",
  }, message);
  const now = JSON.parse(merged!) as State;
  assert.equal((now.settings as unknown as { label: string }).label, "backup", message);
  assert.deepEqual(now.users!.map(({ id, passwordHash }) => [id, passwordHash]), [["ada", "changed since"], ["new", "hash-new"]], message);
}

/** Runs a start that dies at the given operation: it is never answered, as after a power cut. */
async function dieAt(dataDir: string, step: number, when: "before" | "after" | "halfway", real: SwapIo): Promise<"died" | "finished"> {
  let count = 0;
  let died!: () => void;
  const death = new Promise<"died">((resolve) => { died = () => resolve("died"); });
  const guard = async (work: () => Promise<void>, half?: () => Promise<void>) => {
    if (count++ !== step) return work();
    if (when === "after") await work();
    if (when === "halfway") await half?.();
    died();
    return new Promise<void>(() => undefined);
  };
  const io: SwapIo = {
    move: (from, to) => guard(() => real.move(from, to)),
    write: (file, text) => guard(() => real.write(file, text), () => writeFile(`${file}.dead.tmp`, text.slice(0, 5))),
    // A folder is deleted file by file, so a cut can leave a part of it.
    remove: (target) => guard(() => real.remove(target), async () => {
      const [first] = await readdir(target).catch(() => [] as string[]);
      if (first) await rm(path.join(target, first), { recursive: true });
    }),
  };
  return Promise.race([death, applyPendingRestore(dataDir, io).then(async (restore) => { await restore?.confirm(); return "finished" as const; })]);
}

const real: SwapIo = {
  move: rename,
  write: async (file, text) => { await writeFile(`${file}.new`, text); await rename(`${file}.new`, file); },
  remove: (target) => rm(target, { recursive: true, force: true }),
};

test("the next start puts the backup in place and keeps the accounts, the key and the journals of today", async (t) => {
  const { dataDir } = await planned(t);
  const restore = await applyPendingRestore(dataDir);
  assert.ok(restore);
  await assertRestored(dataDir);
  assert.equal(await readRestoreResult(dataDir), undefined, "nothing is announced before the server has started");
  await restore.confirm();
  assert.deepEqual(await leftovers(dataDir), ["result.json"]);
  const result = await readRestoreResult(dataDir);
  assert.equal(result?.outcome, "restored");
  assert.equal(result?.safetyCopy, "2026-12-26_120000");
  assert.equal(await applyPendingRestore(dataDir), undefined, "a later start has nothing to do");
  await assertRestored(dataDir);
});

for (const when of ["before", "halfway", "after"] as const) {
  test(`a power cut ${when} any step of the swap still ends with the whole backup`, async (t) => {
    let step = 0;
    for (; ; step += 1) {
      const { dataDir } = await planned(t);
      const end = await dieAt(dataDir, step, when, real);
      if (end === "finished") break;
      const restore = await applyPendingRestore(dataDir);
      await restore?.confirm();
      await assertRestored(dataDir, `cut ${when} step ${step}`);
      assert.equal((await readRestoreResult(dataDir))?.outcome, "restored", `cut ${when} step ${step}`);
      if (when !== "after") assert.deepEqual(await leftovers(dataDir), ["result.json"], `cut ${when} step ${step}`);
    }
    assert.ok(step > 15, `only ${step} steps were tried`);
  });

  test(`a power cut ${when} any step of the way back still ends with the whole previous data`, async (t) => {
    let step = 0;
    for (; ; step += 1) {
      const { dataDir, at } = await planned(t);
      await applyPendingRestore(dataDir);
      await put(dataDir, { "application.sqlite-wal": "written by the failed start", "made-by-the-new-version.json": "x", "application.sqlite": "migrated" });
      await writeFile(at.failedStart, "no such table");
      const end = await dieAt(dataDir, step, when, real);
      if (end === "finished") break;
      assert.equal(await applyPendingRestore(dataDir), undefined);
      assert.deepEqual(await held(dataDir), TODAY, `cut ${when} step ${step}`);
      const result = await readRestoreResult(dataDir);
      assert.equal(result?.outcome, "rolledBack");
      assert.equal(result?.reason, "no such table");
    }
    assert.ok(step > 15, `only ${step} steps were tried`);
  });
}

test("a start that ended with an error is taken back at once", async (t) => {
  const { dataDir, at } = await planned(t);
  await applyPendingRestore(dataDir);
  await writeFile(at.failedStart, "no such table");
  assert.equal(await applyPendingRestore(dataDir), undefined);
  assert.deepEqual(await held(dataDir), TODAY);
  assert.deepEqual(await leftovers(dataDir), ["result.json"]);
});

test("starts that ended without a word get three attempts", async (t) => {
  const { dataDir } = await planned(t);
  for (let start = 1; start <= 3; start += 1) assert.ok(await applyPendingRestore(dataDir), `start ${start}`);
  assert.equal(await applyPendingRestore(dataDir), undefined);
  assert.deepEqual(await held(dataDir), TODAY);
});

test("a file that refuses to move brings the previous data back", async (t) => {
  for (const stuck of [2, 9, 13]) {
    const { dataDir } = await planned(t);
    let moves = 0;
    const io: SwapIo = { ...real, move: async (from, to) => { if (moves++ === stuck) throw new Error("EPERM"); await real.move(from, to); } };
    assert.equal(await applyPendingRestore(dataDir, io), undefined);
    assert.deepEqual(await held(dataDir), TODAY, `move ${stuck}`);
    assert.equal((await readRestoreResult(dataDir))?.outcome, "rolledBack");
  }
});

test("a prepared copy with a file missing or cut short is not used", async (t) => {
  for (const spoil of [(folder: string) => rm(path.join(folder, "library/lib_1.json")), (folder: string) => writeFile(path.join(folder, "application.sqlite"), "the")]) {
    const { dataDir, at } = await planned(t);
    await spoil(at.incoming);
    assert.equal(await applyPendingRestore(dataDir), undefined);
    assert.deepEqual(await held(dataDir), TODAY);
    assert.equal((await readRestoreResult(dataDir))?.outcome, "notStarted");
    assert.deepEqual(await leftovers(dataDir), ["result.json"]);
  }
});

test("a copy left without a plan is waste, and a plan nobody can read stops the start", async (t) => {
  const { dataDir, at } = await planned(t);
  await rm(at.plan);
  assert.equal(await applyPendingRestore(dataDir), undefined);
  assert.deepEqual(await held(dataDir), TODAY);
  assert.deepEqual(await leftovers(dataDir), []);
  await writeFile(at.plan, "{\"version\":1,");
  await assert.rejects(applyPendingRestore(dataDir), /When a restore gets stuck/);
  assert.deepEqual(await held(dataDir), TODAY);
});

test("the key comes along when the backup has one", async (t) => {
  const { dataDir } = await planned(t, { ...BACKUP, "media-server.key": "the backup's key" });
  await (await applyPendingRestore(dataDir))!.confirm();
  assert.equal((await held(dataDir))["media-server.key"], "the backup's key");
});

test("what cannot be tidied up afterwards does not stop this start or the next one", async (t) => {
  const { dataDir } = await planned(t);
  const io: SwapIo = { ...real, remove: async () => { throw new Error("EBUSY"); } };
  await (await applyPendingRestore(dataDir, io))!.confirm();
  assert.equal(await applyPendingRestore(dataDir, io), undefined);
  await assertRestored(dataDir);
  const { at } = (await readRestoreResult(dataDir))!;
  assert.equal(await applyPendingRestore(dataDir), undefined);
  assert.deepEqual(await leftovers(dataDir), ["result.json"]);
  assert.equal((await readRestoreResult(dataDir))!.at, at, "it is still the same restore");
});

test("a result that cannot be written is still told by the server that runs on the backup", async (t) => {
  const { dataDir } = await planned(t);
  const io: SwapIo = { ...real, write: async (file, text) => { if (file.endsWith("result.json")) throw new Error("ENOSPC"); await real.write(file, text); } };
  await (await applyPendingRestore(dataDir, io))!.confirm();
  assert.equal((await readRestoreResult(dataDir))?.outcome, "restored");
});

test("a server that cannot record the end of a restore does not run on", async (t) => {
  const { dataDir } = await planned(t);
  let full = false;
  const io: SwapIo = { ...real, write: async (file, text) => { if (full) throw new Error("ENOSPC"); await real.write(file, text); } };
  const restore = (await applyPendingRestore(dataDir, io))!;
  full = true;
  await assert.rejects(restore.confirm(), /ENOSPC/);
});
