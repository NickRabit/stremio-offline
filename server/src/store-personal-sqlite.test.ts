import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Store, type State } from "./store.js";
import { openAppDatabase, StorageError, type AppDatabase, type Statement } from "./storage/app-database.js";
import type { UserData, UserRecord } from "./users.js";
import { watchedFloorsOf, watchedItemKey, watchedItemsOf, type WatchedFloor, type WatchedItem } from "./watch-history.js";
import type { OutboxEntry } from "./trackers/types.js";

const ADA = "usr_00000001";
const BOB = "usr_00000002";
const CREATED = "2026-01-01T00:00:00.000Z";

const user = (id: string, username: string): UserRecord => ({
  id,
  username,
  passwordHash: "scrypt$aa$bb",
  secret: `secret-${id}`,
  role: "admin",
  createdAt: CREATED,
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
});

const personal = (label: string, remote = true): UserData => ({
  prefs: { uiLanguage: "cs", audioLanguage: "cs", subtitleLanguage: "en" },
  favorites: [`lib_00000001/${label} movie.mkv`],
  watchlist: {
    [`movie:${label}`]: { type: "movie", id: label, name: `${label} watch`, addedAt: CREATED },
  },
  progress: {
    [`file:lib_00000001/${label} movie.mkv`]: {
      position: 120,
      duration: 600,
      title: `${label} movie`,
      updatedAt: CREATED,
    },
  },
  watchedSeries: {
    [`series-${label}`]: { name: `${label} show`, season: 1, episode: 2, updatedAt: CREATED },
  },
  watchedTitles: {
    [`movie:${label}`]: { finishedAt: CREATED },
  },
  titleStatus: {
    [`movie:${label}`]: { status: "planned", updatedAt: CREATED, ids: [label] },
  },
  ...(remote ? { remoteMedia: { [`remote-${label}`]: { position: 30, duration: 300 } } } : {}),
});

const seededState = (): State => ({
  schemaVersion: 3,
  addons: [],
  settings: {
    concurrentDownloads: 7,
    parallelPerProvider: 1,
    downloadSegments: 2,
    libraryAutoScan: true,
    libraryScanPauseOnDownload: false,
    secureMode: true,
    addonRefreshHours: 24,
    defaultMovieLibrary: "",
    defaultSeriesLibrary: "",
    realDebridToken: "",
    tmdbApiKey: "",
  },
  defaultsInstalled: true,
  users: [user(ADA, "ada"), user(BOB, "bob")],
  userData: {
    [ADA]: personal("Ada"),
    [BOB]: personal("Bob"),
  },
  libraries: [],
});

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "store-personal-sqlite-"));
  const databases: AppDatabase[] = [];
  let database = await openAppDatabase({ dataDir });
  databases.push(database);
  t.after(async () => {
    for (const opened of databases.reverse()) {
      try {
        await opened.close();
      } catch (error) {
        if (!(error instanceof StorageError) || error.code !== "broken") throw error;
      }
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    dataDir,
    file: path.join(dataDir, "state.json"),
    get database() { return database; },
    async reopen() {
      await database.close();
      database = await openAppDatabase({ dataDir });
      databases.push(database);
      return database;
    },
    async seed(state: State = seededState()) {
      await writeFile(path.join(dataDir, "state.json"), JSON.stringify(state, null, 2));
    },
  };
}

function observingBatch(database: AppDatabase, batches: Statement[][]): AppDatabase {
  return new Proxy(database, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          batches.push(statements);
          return await target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function controllableBatch(database: AppDatabase, batches: Statement[][]) {
  const control = { failNext: false };
  const wrapped = new Proxy(database, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          batches.push(statements);
          if (control.failNext) {
            control.failNext = false;
            throw new Error("database write failed");
          }
          return await target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { database: wrapped, control };
}

function recordingWrites(fail: { value: boolean } = { value: false }) {
  const writes: string[] = [];
  return {
    writes,
    fail,
    hook: async (file: string, data: string) => {
      if (fail.value) throw new Error("state write failed");
      writes.push(data);
      await writeFile(file, data, { mode: 0o600 });
    },
  };
}

async function marker(database: AppDatabase) {
  const row = await database.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", ["domain.personal"]);
  return row ? JSON.parse(row.value) as Record<string, unknown> : undefined;
}

test("hot personal data imports into rows and strips the cold state file", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const original = await readFile(fixtureState.file);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);

  await store.load();

  const imported = await marker(fixtureState.database);
  assert.equal(imported?.source, "state.json");
  assert.equal(imported?.users, 2);
  assert.equal(imported?.rows, 14);
  assert.deepEqual(
    await fixtureState.database.get("SELECT COUNT(*) AS count FROM personal_rows"),
    { count: 14 },
  );
  const backups = await readdir(path.join(fixtureState.dataDir, "migration-backup"));
  assert.equal(backups.length, 1);
  assert.equal(backups[0], `state-${String(imported?.importedAt)}.json`);
  // The copy holds every personal collection of the original, under the same account ids.
  const copy = JSON.parse(await readFile(path.join(fixtureState.dataDir, "migration-backup", backups[0]!), "utf8")) as State;
  const source = JSON.parse(original.toString("utf8")) as State;
  for (const id of [ADA, BOB]) {
    for (const domain of ["favorites", "progress", "watchedSeries", "watchedTitles", "watchlist", "titleStatus", "remoteMedia"] as const) {
      assert.deepEqual(copy.userData?.[id]?.[domain], source.userData?.[id]?.[domain], `${id} ${domain}`);
    }
  }

  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  assert.equal(saved.settings.concurrentDownloads, 7);
  assert.equal(saved.users?.length, 2);
  assert.deepEqual(saved.userData?.[ADA]?.prefs, personal("Ada").prefs);
  for (const id of [ADA, BOB]) {
    for (const domain of ["favorites", "progress", "watchedSeries", "watchedTitles", "watchlist", "titleStatus", "remoteMedia"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(saved.userData?.[id], domain), false);
    }
  }
});

test("a restart restores every hot personal collection from rows", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  const expected = {
    [ADA]: structuredClone(first.userData(ADA)),
    [BOB]: structuredClone(first.userData(BOB)),
  };

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();

  assert.deepEqual(restarted.userData(ADA), expected[ADA]);
  assert.deepEqual(restarted.userData(BOB), expected[BOB]);
});

test("a deferred position change writes one row and leaves state.json alone", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const writer = recordingWrites();
  const store = new Store(fixtureState.dataDir, undefined, { writeState: writer.hook });
  store.attachDatabase(observingBatch(fixtureState.database, batches));
  await store.load();
  batches.length = 0;
  writer.writes.length = 0;
  const key = `file:lib_00000001/Ada movie.mkv`;
  const changed = { position: 300, duration: 600, title: "Ada movie", updatedAt: "2026-01-02T00:00:00.000Z" };

  await store.updateLater((state) => { state.userData![ADA]!.progress[key] = changed; }, 60_000);
  await store.flush();

  assert.equal(writer.writes.length, 0);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.length, 1);
  assert.match(batches[0]![0]!.sql, /^INSERT INTO personal_rows /);
  assert.deepEqual(batches[0]![0]!.params, [ADA, "progress", key, JSON.stringify(changed)]);
});

test("a cold change writes state.json without touching personal rows", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const writer = recordingWrites();
  const store = new Store(fixtureState.dataDir, undefined, { writeState: writer.hook });
  store.attachDatabase(observingBatch(fixtureState.database, batches));
  await store.load();
  batches.length = 0;
  writer.writes.length = 0;

  await store.update((state) => { state.settings.logLevel = "DEBUG"; });

  assert.equal(batches.length, 0);
  assert.equal(writer.writes.length, 1);
  const saved = JSON.parse(writer.writes[0]!) as State;
  assert.equal(saved.settings.logLevel, "DEBUG");
  assert.equal(Object.prototype.hasOwnProperty.call(saved.userData?.[ADA], "progress"), false);
});

test("an update that changes nothing writes neither database rows nor state.json", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const writer = recordingWrites();
  const store = new Store(fixtureState.dataDir, undefined, { writeState: writer.hook });
  store.attachDatabase(observingBatch(fixtureState.database, batches));
  await store.load();
  batches.length = 0;
  writer.writes.length = 0;

  await store.update(() => {});

  assert.equal(batches.length, 0);
  assert.equal(writer.writes.length, 0);
});

test("deleting an account deletes all of its personal rows", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(observingBatch(fixtureState.database, batches));
  await store.load();
  batches.length = 0;

  await store.update((state) => {
    state.users = state.users?.filter((entry) => entry.id !== ADA);
    delete state.userData![ADA];
  });

  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.filter((statement) => statement.sql.startsWith("DELETE FROM personal_rows")).length, 7);
  assert.equal(await fixtureState.database.get("SELECT user_id FROM personal_rows WHERE user_id = ?", [ADA]), undefined);
  assert.equal(await fixtureState.database.get("SELECT COUNT(*) AS count FROM personal_rows WHERE user_id = ?", [BOB]).then((row) => row?.count), 7);
});

test("a change to both files whose row batch fails stands, and the rows follow on the next write", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const controlled = controllableBatch(fixtureState.database, batches);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(controlled.database);
  await store.load();
  controlled.control.failNext = true;

  // The journaled state.json is the commit, so the update succeeds and memory keeps it.
  await store.update((state) => {
    state.userData![ADA]!.progress.changed = { position: 1, duration: 2 };
    state.settings.logLevel = "ERROR";
  });
  assert.equal(store.settings().logLevel, "ERROR");
  assert.ok(store.userData(ADA).progress.changed);
  const journaled = JSON.parse(await readFile(fixtureState.file, "utf8")) as Record<string, unknown>;
  assert.ok(Array.isArray(journaled.personalPending), "the journal stays until the rows land");

  await store.flush();
  const row = await fixtureState.database.get<{ data: string }>(
    "SELECT data FROM personal_rows WHERE user_id = ? AND domain = ? AND key = ?",
    [ADA, "progress", "changed"],
  );
  assert.equal(row?.data, JSON.stringify({ position: 1, duration: 2 }));
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as Record<string, unknown>;
  assert.equal("personalPending" in saved, false);
});

test("a failed state.json write writes no rows at all", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const writer = recordingWrites();
  const batches: Statement[][] = [];
  const store = new Store(fixtureState.dataDir, undefined, { writeState: writer.hook });
  store.attachDatabase(observingBatch(fixtureState.database, batches));
  await store.load();
  const beforeData = structuredClone(store.userData(ADA));
  batches.length = 0;
  writer.fail.value = true;

  await assert.rejects(store.update((state) => {
    state.userData![ADA]!.progress.changed = { position: 1, duration: 2 };
    state.settings.logLevel = "ERROR";
  }), /state write failed/);

  assert.deepEqual(store.userData(ADA), beforeData);
  assert.equal(batches.length, 0, "the rows are not touched when state.json could not be written");
});

test("an account deletion interrupted after state.json still ends consistent after a restart", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const controlled = controllableBatch(fixtureState.database, batches);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(controlled.database);
  await store.load();
  controlled.control.failNext = true;

  // The deletion is answered as done, and it is done whichever moment the process stops.
  await store.update((state) => {
    state.users = (state.users ?? []).filter((user) => user.id !== BOB);
    delete state.userData![BOB];
  });
  assert.equal(store.users().some((user) => user.id === BOB), false);

  // The process stops before the deferred retry: a restart reads state.json without Bob.
  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.equal(restarted.users().some((user) => user.id === BOB), false, "the deletion stands");
  // Bob's rows stay behind, unloaded: his id is never reused, so they surface nowhere.
  const onDisk = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  assert.equal(Object.keys(onDisk.userData ?? {}).includes(BOB), false);
  assert.ok(Object.keys(restarted.userData(ADA).progress).length > 0, "the other account keeps its rows");
});

test("an account deletion whose state.json write failed keeps the account and all of its rows after a restart", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const writer = recordingWrites();
  const store = new Store(fixtureState.dataDir, undefined, { writeState: writer.hook });
  store.attachDatabase(fixtureState.database);
  await store.load();
  const bob = structuredClone(store.userData(BOB));
  writer.fail.value = true;

  await assert.rejects(store.update((state) => {
    state.users = (state.users ?? []).filter((user) => user.id !== BOB);
    delete state.userData![BOB];
  }), /state write failed/);

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.equal(restarted.users().some((user) => user.id === BOB), true);
  assert.deepEqual(restarted.userData(BOB), bob);
});

test("rows win over stale hot fields and the next cold write strips them", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  const imported = structuredClone(first.userData(ADA));
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  saved.userData![ADA] = {
    ...saved.userData![ADA]!,
    favorites: ["stale"],
    progress: { stale: { position: 1 } },
    watchedSeries: { stale: {} },
    watchedTitles: { stale: {} },
    watchlist: { stale: {} },
    titleStatus: { stale: {} },
    remoteMedia: { stale: {} },
  };
  await writeFile(fixtureState.file, JSON.stringify(saved, null, 2));

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.deepEqual(restarted.userData(ADA), imported);
  assert.ok((JSON.parse(await readFile(fixtureState.file, "utf8")) as State).userData?.[ADA]?.progress);

  await restarted.update((state) => { state.settings.addonRefreshHours = 8; });
  const stripped = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  for (const domain of ["favorites", "progress", "watchedSeries", "watchedTitles", "watchlist", "titleStatus", "remoteMedia"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(stripped.userData?.[ADA], domain), false);
  }
});

test("rows for an account absent from state.userData are kept but not loaded", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  await fixtureState.database.run(
    "INSERT INTO personal_rows (user_id, domain, key, data) VALUES (?, ?, ?, ?)",
    ["usr_ffffffff", "progress", "orphan", JSON.stringify({ position: 1 })],
  );

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  await restarted.update((state) => { state.settings.logLevel = "DEBUG"; });

  assert.equal(restarted.users().some((user) => user.id === "usr_ffffffff"), false);
  assert.ok(await fixtureState.database.get("SELECT user_id FROM personal_rows WHERE user_id = ?", ["usr_ffffffff"]));
});

test("JSON mode keeps writing hot personal fields into state.json", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "store-personal-json-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Store(directory);
  await store.load();

  await store.update((state) => {
    state.users = [user(ADA, "ada")];
    state.userData = { [ADA]: personal("Ada", false) };
  });

  const saved = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")) as State;
  assert.deepEqual(saved.userData?.[ADA]?.progress, personal("Ada", false).progress);
});

test("a migrated install whose state.json is missing refuses to start and keeps every row", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  const before = (await fixtureState.database.all("SELECT user_id FROM personal_rows")).length;
  assert.ok(before > 0);
  const kept = await readFile(fixtureState.file, "utf8");

  // A mis-mounted volume or a deleted file. Carrying on would offer first-run setup.
  await rm(fixtureState.file);
  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await assert.rejects(restarted.load(), /state\.json is missing/);
  assert.equal(restarted.users().length, 0);
  await assert.rejects(readFile(fixtureState.file, "utf8"), { code: "ENOENT" }, "no new state is written");
  assert.equal((await fixtureState.database.all("SELECT user_id FROM personal_rows")).length, before);

  // Putting the file back is all it takes.
  await writeFile(fixtureState.file, kept);
  const restored = new Store(fixtureState.dataDir);
  restored.attachDatabase(await fixtureState.reopen());
  await restored.load();
  assert.ok(Object.keys(restored.userData(ADA).progress).length > 0);
});

test("a first start without state.json writes no file and no marker, and a later start imports", async (t) => {
  const fixtureState = await fixture(t);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();

  await assert.rejects(readFile(fixtureState.file, "utf8"), { code: "ENOENT" });
  assert.equal(await marker(fixtureState.database), undefined, "nothing is recorded for a state that was never read");

  // A state.json that appears afterwards (a restored backup) is imported on the next start.
  await fixtureState.seed();
  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.ok(await marker(fixtureState.database));
  assert.ok(Object.keys(restarted.userData(ADA).progress).length > 0);
});

test("a new install imports its rows on the first write that names an account", async (t) => {
  const fixtureState = await fixture(t);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();
  assert.equal(store.watchHistoryActive, false);

  await store.update((state) => {
    state.users = [user(ADA, "ada")];
    state.userData = { [ADA]: personal("Ada") };
  });

  assert.ok(await marker(fixtureState.database), "the first account write imports at once");
  assert.equal(store.watchHistoryActive, true);
  const migrated = () => fixtureState.database.get("SELECT value FROM meta WHERE key = 'watchHistory.migratedAt'");
  for (let i = 0; i < 50 && !(await migrated()); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(await migrated(), "the migration ran once the first write released the queue");
  await store.update((state) => {
    state.userData![ADA]!.watched = { [JSON.stringify(["movie", "tt1", 0, 0])]: { played: 1, plays: 1, origin: "play", updatedAt: CREATED } };
  });
  const onDisk = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  assert.equal(onDisk.userData?.[ADA]?.progress, undefined, "the personal maps left state.json");
  assert.equal(onDisk.userData?.[ADA]?.watched, undefined);
  assert.equal(typeof onDisk.watchHistoryMigratedAt, "string");
  const rows = await fixtureState.database.all<{ title_id: string }>("SELECT title_id FROM watched_items");
  assert.deepEqual(rows.map((row) => row.title_id), ["tt1"]);
});

test("a fresh install's empty pre-accounts keys are claimed and imported by the first account", async (t) => {
  const fixtureState = await fixture(t);
  await writeFile(fixtureState.file, JSON.stringify({ addons: [], defaultsInstalled: true, favorites: [], progress: {} }, null, 2));
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();
  assert.equal(store.watchHistoryActive, false);

  await store.update((state) => {
    const legacy = state as unknown as Record<string, unknown>;
    delete legacy.favorites;
    delete legacy.progress;
    state.users = [user(ADA, "ada")];
    state.userData = { [ADA]: { ...personal("Ada"), watchedSeries: { tt9: { season: 2, episode: 3, updatedAt: CREATED } } } };
  });

  assert.ok(await marker(fixtureState.database));
  assert.equal(store.watchHistoryActive, true);
  // The claimed marker becomes a floor once the write has released the queue.
  for (let i = 0; i < 50 && !(await marker(fixtureState.database)) || (await fixtureState.database.all("SELECT 1 FROM watched_floors")).length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
  const floors = await fixtureState.database.all<{ title_id: string; season: number; episode: number }>("SELECT title_id, season, episode FROM watched_floors");
  assert.deepEqual(floors.map((row) => ({ ...row })), [{ title_id: "tt9", season: 2, episode: 3 }]);
});

test("a state.json restored from before the migration does not migrate again", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  const floorsBefore = await fixtureState.database.all("SELECT * FROM watched_floors");
  assert.ok(floorsBefore.length > 0);
  // The account moves on after the migration; the floors must keep the old point.
  await first.update((state) => {
    for (const data of Object.values(state.userData ?? {})) {
      data.watchedSeries = Object.fromEntries(Object.entries(data.watchedSeries ?? {})
        .map(([id, marker]) => {
          const known = marker as { season: number; episode: number; updatedAt: string };
          return [id, { ...known, episode: known.episode + 5 }];
        }));
      // A show started after the migration has a pointer and, rightly, no floor.
      data.watchedSeries = { ...data.watchedSeries, tt7777777: { season: 3, episode: 4, updatedAt: CREATED } };
    }
  });
  // The owner restores a state.json written before the migration stamped it.
  const restored = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  delete restored.watchHistoryMigratedAt;
  await writeFile(fixtureState.file, JSON.stringify(restored, null, 2));

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.deepEqual(await fixtureState.database.all("SELECT * FROM watched_floors"), floorsBefore);
  const onDisk = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  assert.equal(typeof onDisk.watchHistoryMigratedAt, "string", "the stamp comes back from the database");
});

test("a pre-accounts state whose strip write fails keeps its account id and data on the next start", async (t) => {
  const fixtureState = await fixture(t);
  await writeFile(fixtureState.file, JSON.stringify({
    addons: [], settings: {}, defaultsInstalled: true,
    auth: { username: "ada", passwordHash: "scrypt$00$00", secret: "secret-secret-secret" },
    favorites: ["lib_00000001/Film.mkv"],
    progress: { "file:lib_00000001/Film.mkv": { position: 60, duration: 600, title: "Film", updatedAt: CREATED } },
  }, null, 2));
  let writes = 0;
  const failing = new Store(fixtureState.dataDir, undefined, {
    writeState: async (file, data) => {
      writes += 1;
      // The account migration is saved; the strip that follows the row import fails.
      if (writes === 2) throw new Error("state write failed");
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  failing.attachDatabase(fixtureState.database);
  await assert.rejects(failing.load(), /state write failed/);
  const id = failing.users()[0]!.id;

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.equal(restarted.users()[0]?.id, id, "the account keeps the id its rows are keyed by");
  assert.deepEqual(restarted.userData(id).favorites, ["lib_00000001/Film.mkv"]);
  assert.ok(restarted.userData(id).progress["file:lib_00000001/Film.mkv"]);
});

test("restoring the migration-backup copy of a pre-accounts state reattaches its rows", async (t) => {
  const fixtureState = await fixture(t);
  await writeFile(fixtureState.file, JSON.stringify({
    addons: [], settings: {}, defaultsInstalled: true,
    auth: { username: "ada", passwordHash: "scrypt$00$00", secret: "secret-secret-secret" },
    favorites: ["lib_00000001/Film.mkv"],
  }, null, 2));
  // The first boot migrates the account and saves it; the second finds it claimed and imports.
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  const second = new Store(fixtureState.dataDir);
  second.attachDatabase(await fixtureState.reopen());
  await second.load();
  const id = second.users()[0]!.id;
  assert.ok(await marker(fixtureState.database));

  const [copy] = await readdir(path.join(fixtureState.dataDir, "migration-backup"));
  await writeFile(fixtureState.file, await readFile(path.join(fixtureState.dataDir, "migration-backup", copy!), "utf8"));
  const restored = new Store(fixtureState.dataDir);
  restored.attachDatabase(await fixtureState.reopen());
  await restored.load();
  assert.equal(restored.users()[0]?.id, id);
  assert.deepEqual(restored.userData(id).favorites, ["lib_00000001/Film.mkv"]);
});

test("unclaimed top-level personal data keeps the store in state.json until an account owns it", async (t) => {
  const fixtureState = await fixture(t);
  await writeFile(fixtureState.file, JSON.stringify({
    addons: [], settings: {}, defaultsInstalled: true,
    favorites: ["lib_00000001/Film.mkv"],
    progress: { "file:lib_00000001/Film.mkv": { position: 60, duration: 600, title: "Film", updatedAt: CREATED } },
  }, null, 2));
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();
  assert.equal(await marker(fixtureState.database), undefined, "nothing is imported while no account owns the data");

  const created = await store.adoptEnvCredentials({ username: "ada", password: "secret-secret" });
  assert.ok(created);
  const id = store.users()[0]!.id;
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  assert.deepEqual(saved.userData?.[id]?.favorites, ["lib_00000001/Film.mkv"], "the claim lands in state.json in one write");

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.ok(await marker(fixtureState.database));
  assert.deepEqual(restarted.userData(id).favorites, ["lib_00000001/Film.mkv"]);
  assert.ok(restarted.userData(id).progress["file:lib_00000001/Film.mkv"]);
});

test("two watchlist keys that differ only after a NUL stay two rows", async (t) => {
  const fixtureState = await fixture(t);
  const state = seededState();
  state.userData![ADA]!.watchlist = {
    "movie:tt123": { type: "movie", id: "tt123", name: "One", addedAt: CREATED },
    "movie:tt123\u0000alt": { type: "movie", id: "tt123\u0000alt", name: "Two", addedAt: CREATED },
  };
  await fixtureState.seed(state);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();
  assert.equal((await fixtureState.database.all("SELECT key FROM personal_rows WHERE user_id = ? AND domain = 'watchlist'", [ADA])).length, 2);

  await store.update((next) => { delete next.userData![ADA]!.watchlist["movie:tt123\u0000alt"]; });
  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.deepEqual(Object.keys(restarted.userData(ADA).watchlist), ["movie:tt123"]);
});

test("a change to both files interrupted before the rows landed is completed at the next start", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const controlled = controllableBatch(fixtureState.database, batches);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(controlled.database);
  await store.load();
  controlled.control.failNext = true;

  // Like forgetting a library: the cold state changes and a favourite goes with it.
  await store.update((state) => {
    state.settings.logLevel = "ERROR";
    state.userData![ADA]!.favorites = [];
  });

  // The process stops before the deferred retry. The next start finishes the change.
  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.equal(restarted.settings().logLevel, "ERROR");
  assert.deepEqual(restarted.userData(ADA).favorites, []);
  const favorites = await fixtureState.database.get<{ data: string }>(
    "SELECT data FROM personal_rows WHERE user_id = ? AND domain = 'favorites'", [ADA],
  );
  assert.equal(favorites?.data, "[]");

  await restarted.update((state) => { state.settings.logLevel = "INFO"; });
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as Record<string, unknown>;
  assert.equal("personalPending" in saved, false, "the journal is gone once replayed");
});

test("a change to only the rows writes no journal and no state.json", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const writer = recordingWrites();
  const store = new Store(fixtureState.dataDir, undefined, { writeState: writer.hook });
  store.attachDatabase(fixtureState.database);
  await store.load();
  const writesBefore = writer.writes.length;
  await store.update((state) => { state.userData![ADA]!.favorites = ["lib_00000001/Other.mkv"]; });
  assert.equal(writer.writes.length, writesBefore);
});

test("two keys that differ only after a NUL both survive a restart", async (t) => {
  const fixtureState = await fixture(t);
  const state = seededState();
  state.userData![ADA]!.watchlist = {
    "movie:tt123": { type: "movie", id: "tt123", name: "One", addedAt: CREATED },
    "movie:tt123\u0000alt": { type: "movie", id: "tt123\u0000alt", name: "Two", addedAt: CREATED },
  };
  await fixtureState.seed(state);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  const watchlist = restarted.userData(ADA).watchlist as Record<string, { name: string }>;
  assert.deepEqual(Object.keys(watchlist).sort(), ["movie:tt123", "movie:tt123\u0000alt"]);
  assert.equal(watchlist["movie:tt123\u0000alt"]?.name, "Two");
  // And nothing is rewritten for them: both rows match what memory holds.
  const batches: Statement[][] = [];
  const again = new Store(fixtureState.dataDir);
  again.attachDatabase(observingBatch(await fixtureState.reopen(), batches));
  await again.load();
  await again.update((next) => { next.settings.logLevel = "DEBUG"; });
  assert.equal(batches.length, 0);
});

test("a key that starts with U+FEFF stays distinct from the same key without it", async (t) => {
  const fixtureState = await fixture(t);
  const state = seededState();
  state.userData![ADA]!.watchlist = {
    "abc": { type: "movie", id: "abc", name: "Plain", addedAt: CREATED },
    "\uFEFFabc": { type: "movie", id: "\uFEFFabc", name: "Marked", addedAt: CREATED },
  };
  await fixtureState.seed(state);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  const watchlist = restarted.userData(ADA).watchlist as Record<string, { name: string }>;
  assert.equal(watchlist["abc"]?.name, "Plain");
  assert.equal(watchlist["\uFEFFabc"]?.name, "Marked");
});

test("watched maps live in their tables and return after a reload", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();
  const itemKey = watchedItemKey("movie", "tt900", 0, 0);
  const item: WatchedItem = {
    played: 1,
    plays: 2,
    lastPlayed: "2026-02-01T00:00:00.000Z",
    origin: "play",
    updatedAt: "2026-02-01T00:00:00.000Z",
  };
  const floor: WatchedFloor = { season: 4, episode: 7, at: "2026-02-02T00:00:00.000Z" };

  await store.update((state) => {
    const data = state.userData![ADA]!;
    data.watched = { ...(data.watched ?? {}), [itemKey]: item };
    data.watchedFloors = { ...(data.watchedFloors ?? {}), "tt901": floor };
  });

  assert.deepEqual(
    await fixtureState.database.get(
      "SELECT played, plays, last_played, origin, updated_at FROM watched_items WHERE user_id = ? AND kind = ? AND title_id = ? AND season = ? AND episode = ?",
      [ADA, "movie", "tt900", 0, 0],
    ),
    { played: 1, plays: 2, last_played: item.lastPlayed, origin: "play", updated_at: item.updatedAt },
  );
  assert.deepEqual(
    await fixtureState.database.get("SELECT season, episode, at FROM watched_floors WHERE user_id = ? AND title_id = ?", [ADA, "tt901"]),
    { season: 4, episode: 7, at: floor.at },
  );
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as Record<string, any>;
  assert.equal("watchedPending" in saved, false);
  for (const id of [ADA, BOB]) {
    assert.equal(Object.prototype.hasOwnProperty.call(saved.userData?.[id], "watched"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(saved.userData?.[id], "watchedFloors"), false);
  }

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.deepEqual(watchedItemsOf(restarted.userData(ADA))[itemKey], item);
  assert.deepEqual(watchedFloorsOf(restarted.userData(ADA))["tt901"], floor);
});

test("an unchanged watched write issues no watched statement", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(observingBatch(fixtureState.database, batches));
  await store.load();
  const key = watchedItemKey("episode", "tt902", 1, 2);
  const item: WatchedItem = {
    played: 1,
    plays: 1,
    lastPlayed: "2026-02-01T00:00:00.000Z",
    origin: "play",
    updatedAt: "2026-02-01T00:00:00.000Z",
  };
  await store.update((state) => {
    state.userData![ADA]!.watched = { ...(state.userData![ADA]!.watched ?? {}), [key]: item };
  });
  batches.length = 0;

  await store.update((state) => {
    state.userData![ADA]!.watched = { ...(state.userData![ADA]!.watched ?? {}), [key]: { ...item } };
  });

  assert.equal(batches.length, 0);
});

test("tracker outbox rows share the watched batch, survive a restart and stay out of state.json", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(observingBatch(fixtureState.database, batches));
  await store.load();
  batches.length = 0;
  const watchedKey = watchedItemKey("movie", "tt910", 0, 0);
  const watched: WatchedItem = {
    played: 1,
    plays: 1,
    lastPlayed: "2026-02-01T00:00:00.000Z",
    origin: "play",
    updatedAt: "2026-02-01T00:00:00.000Z",
  };
  const entry: OutboxEntry = {
    provider: "trakt",
    kind: "movie",
    ids: { imdb: "tt910" },
    season: 0,
    episode: 0,
    watchedAt: "2026-02-01T00:00:00.000Z",
    queuedAt: "2026-02-01T00:00:00.000Z",
  };

  await store.update((state) => {
    const data = state.userData![ADA]!;
    data.watched = { ...(data.watched ?? {}), [watchedKey]: watched };
    data.trackerOutbox = { ...(data.trackerOutbox ?? {}), outbox1: entry };
  });

  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.filter((statement) => statement.sql.startsWith("INSERT INTO watched_items")).length, 1);
  assert.equal(batches[0]!.filter((statement) => statement.sql.startsWith("INSERT INTO tracker_outbox")).length, 1);
  assert.deepEqual(
    await fixtureState.database.get("SELECT data FROM tracker_outbox WHERE user_id = ? AND id = ?", [ADA, "outbox1"]),
    { data: JSON.stringify(entry) },
  );
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as Record<string, unknown>;
  assert.equal("watchedPending" in saved, false);
  assert.equal(Object.prototype.hasOwnProperty.call((saved.userData as Record<string, any>)[ADA], "trackerOutbox"), false);

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.deepEqual(restarted.userData(ADA).trackerOutbox, { outbox1: entry });
});

test("tracker outbox loading accepts history and watchlist actions and drops malformed rows", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const entry: OutboxEntry = {
    provider: "trakt",
    kind: "movie",
    ids: { imdb: "tt911" },
    season: 0,
    episode: 0,
    watchedAt: "2026-02-01T00:00:00.000Z",
    queuedAt: "2026-02-01T00:00:00.000Z",
  };
  const removal: OutboxEntry = { ...entry, action: "remove" };
  const watchlist: OutboxEntry = { ...entry, kind: "show", action: "watchlist-add" };
  const historyShow = { ...entry, kind: "show" };
  const watchlistEpisode = { ...entry, kind: "episode", action: "watchlist-add" };
  const watchlistSeason = { ...entry, season: 1, action: "watchlist-add" };
  const invalidAction = { ...entry, action: "x" };
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "good", JSON.stringify(entry)]);
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "removal", JSON.stringify(removal)]);
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "watchlist", JSON.stringify(watchlist)]);
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "history-show", JSON.stringify(historyShow)]);
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "watchlist-episode", JSON.stringify(watchlistEpisode)]);
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "watchlist-season", JSON.stringify(watchlistSeason)]);
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "invalid-action", JSON.stringify(invalidAction)]);
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "broken", "{not json"]);
  await fixtureState.database.run("INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?)", [ADA, "wrong", "{\"provider\":\"trakt\"}"]);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(await fixtureState.reopen());
  await store.load();
  assert.deepEqual(store.userData(ADA).trackerOutbox, { good: entry, removal, watchlist });
});

test("the watch journal restores an outbox row and an unchanged outbox write issues no statement", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  const entry: OutboxEntry = {
    provider: "trakt",
    kind: "episode",
    ids: { imdb: "tt911" },
    season: 2,
    episode: 3,
    watchedAt: "released",
    queuedAt: "2026-02-02T00:00:00.000Z",
  };
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as Record<string, unknown>;
  saved.watchedPending = [[JSON.stringify(["outbox", ADA, "outbox2"]), JSON.stringify(entry)]];
  await writeFile(fixtureState.file, JSON.stringify(saved, null, 2));

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.deepEqual(restarted.userData(ADA).trackerOutbox, { outbox2: entry });

  const batches: Statement[][] = [];
  const unchanged = new Store(fixtureState.dataDir);
  unchanged.attachDatabase(observingBatch(await fixtureState.reopen(), batches));
  await unchanged.load();
  batches.length = 0;
  await unchanged.update((state) => {
    state.userData![ADA]!.trackerOutbox = { outbox2: { ...entry } };
  });
  assert.equal(batches.length, 0);
});

test("deleting an account deletes its watched rows and floors in the same write", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(observingBatch(fixtureState.database, batches));
  await store.load();
  batches.length = 0;

  await store.update((state) => {
    state.users = state.users?.filter((entry) => entry.id !== ADA);
    delete state.userData![ADA];
  });

  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.filter((statement) => statement.sql.startsWith("DELETE FROM watched_items")).length, 1);
  assert.equal(batches[0]!.filter((statement) => statement.sql.startsWith("DELETE FROM watched_floors")).length, 1);
  assert.equal(await fixtureState.database.get("SELECT user_id FROM watched_items WHERE user_id = ?", [ADA]), undefined);
  assert.equal(await fixtureState.database.get("SELECT user_id FROM watched_floors WHERE user_id = ?", [ADA]), undefined);
  assert.ok(await fixtureState.database.get("SELECT user_id FROM watched_items WHERE user_id = ?", [BOB]));
  assert.ok(await fixtureState.database.get("SELECT user_id FROM watched_floors WHERE user_id = ?", [BOB]));
});

test("a watched journal in state.json restores rows missing from the tables", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const first = new Store(fixtureState.dataDir);
  first.attachDatabase(fixtureState.database);
  await first.load();
  const key = JSON.stringify(["item", ADA, "movie", "tt903", 0, 0]);
  const value = JSON.stringify([1, 2, "2026-02-01T00:00:00.000Z", "play", "2026-02-01T00:00:00.000Z"]);
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as Record<string, any>;
  saved.watchedPending = [[key, value]];
  await writeFile(fixtureState.file, JSON.stringify(saved, null, 2));

  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();

  assert.deepEqual(
    watchedItemsOf(restarted.userData(ADA))[watchedItemKey("movie", "tt903", 0, 0)],
    {
      played: 1,
      plays: 2,
      lastPlayed: "2026-02-01T00:00:00.000Z",
      origin: "play",
      updatedAt: "2026-02-01T00:00:00.000Z",
    },
  );
  await restarted.update((state) => { state.settings.logLevel = "DEBUG"; });
  const replay = JSON.parse(await readFile(fixtureState.file, "utf8")) as Record<string, unknown>;
  assert.equal("watchedPending" in replay, false);
});

test("the watch-history migration writes legacy films and floors exactly once", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(fixtureState.database);
  await store.load();

  const item = await fixtureState.database.get<{ played: number; plays: number; last_played: string; origin: string }>(
    "SELECT played, plays, last_played, origin FROM watched_items WHERE user_id = ? AND kind = 'movie' AND title_id = 'Ada'",
    [ADA],
  );
  assert.deepEqual(item, { played: 1, plays: 1, last_played: CREATED, origin: "migration" });
  assert.deepEqual(
    await fixtureState.database.get("SELECT season, episode, at FROM watched_floors WHERE user_id = ? AND title_id = ?", [ADA, "series-Ada"]),
    { season: 1, episode: 2, at: CREATED },
  );
  assert.equal(typeof store.userData(ADA).watched, "object");
  const saved = JSON.parse(await readFile(fixtureState.file, "utf8")) as State;
  assert.equal(typeof saved.watchHistoryMigratedAt, "string");

  await store.update((state) => {
    state.userData![ADA]!.watchedSeries["series-Ada"] = {
      name: "Changed",
      season: 9,
      episode: 9,
      updatedAt: "2026-02-01T00:00:00.000Z",
    };
  });
  const restarted = new Store(fixtureState.dataDir);
  restarted.attachDatabase(await fixtureState.reopen());
  await restarted.load();
  assert.deepEqual(watchedFloorsOf(restarted.userData(ADA))["series-Ada"], {
    season: 1,
    episode: 2,
    at: CREATED,
  });
});

test("a failed watched-row batch rolls the change back in memory", async (t) => {
  const fixtureState = await fixture(t);
  await fixtureState.seed();
  const batches: Statement[][] = [];
  const controlled = controllableBatch(fixtureState.database, batches);
  const store = new Store(fixtureState.dataDir);
  store.attachDatabase(controlled.database);
  await store.load();
  const before = structuredClone(store.userData(ADA).watched);
  controlled.control.failNext = true;

  await assert.rejects(store.update((state) => {
    state.userData![ADA]!.watched = {
      ...(state.userData![ADA]!.watched ?? {}),
      [watchedItemKey("episode", "tt904", 1, 1)]: {
        played: 1,
        plays: 1,
        origin: "play",
        updatedAt: "2026-02-01T00:00:00.000Z",
      },
    };
  }), /database write failed/);

  assert.deepEqual(store.userData(ADA).watched, before);
});
