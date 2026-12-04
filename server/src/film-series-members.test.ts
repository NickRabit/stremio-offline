import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { FilmSeriesMembers } from "./film-series-members.js";
import {
  openAppDatabase,
  StorageError,
  type AppDatabase,
} from "./storage/app-database.js";

const DAY_MS = 24 * 60 * 60_000;

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "film-series-members-"));
  let database = await openAppDatabase({ dataDir });
  t.after(async () => {
    try {
      await database.close();
    } catch (error) {
      if (!(error instanceof StorageError) || error.code !== "broken") throw error;
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    get database() { return database; },
    async reopen() {
      await database.close();
      database = await openAppDatabase({ dataDir });
      return database;
    },
  };
}

test("membership rows survive a reopen and can be found by series", async (t) => {
  const fixtureStore = await fixture(t);
  const first = new FilmSeriesMembers();
  first.attachDatabase(fixtureStore.database);
  await first.load();
  await first.record(12, 314, 1_000);
  await first.record(13, null, 2_000);
  await first.record(14, 314, 3_000);
  assert.deepEqual(first.membersOf(314), [12, 14]);

  const restarted = new FilmSeriesMembers();
  restarted.attachDatabase(await fixtureStore.reopen());
  await restarted.load();

  assert.deepEqual(restarted.get(12), { seriesId: 314, checkedAt: 1_000 });
  assert.deepEqual(restarted.get(13), { seriesId: null, checkedAt: 2_000 });
  assert.deepEqual(restarted.membersOf(314), [12, 14]);
});

test("membership is due only after ninety days", async () => {
  const members = new FilmSeriesMembers();
  const now = 10 * DAY_MS;
  await members.record(7, null, now);

  assert.equal(members.due(7, now + 90 * DAY_MS - 1), false);
  assert.equal(members.due(7, now + 90 * DAY_MS + 1), true);
  assert.equal(members.due(8, now), true);
});

test("an unchanged answer is not written again until the row is due", async (t) => {
  const { database } = await fixture(t);
  const members = new FilmSeriesMembers();
  members.attachDatabase(database);
  await members.load();

  await members.record(21, 99, 1_000);
  // A title detail opened again the next day: same series, nothing to write.
  await members.record(21, 99, 1_000 + DAY_MS);
  assert.deepEqual(
    await database.get("SELECT tmdb_movie_id, series_id, checked_at FROM film_series_members WHERE tmdb_movie_id = 21"),
    { tmdb_movie_id: 21, series_id: 99, checked_at: 1_000 },
  );
  assert.equal(members.get(21)?.checkedAt, 1_000);

  // Past ninety days the check is renewed, so the backfill does not ask again at once.
  const later = 1_000 + 91 * DAY_MS;
  await members.record(21, 99, later);
  assert.deepEqual(
    await database.get("SELECT tmdb_movie_id, series_id, checked_at FROM film_series_members WHERE tmdb_movie_id = 21"),
    { tmdb_movie_id: 21, series_id: 99, checked_at: later },
  );
});

test("without a database the rows stay in memory and record does not throw", async () => {
  const members = new FilmSeriesMembers();
  await members.record(31, 9, 4_000);

  assert.deepEqual(members.get(31), { seriesId: 9, checkedAt: 4_000 });
  assert.deepEqual(members.membersOf(9), [31]);
});

test("a film that moves to another series leaves the old one", async () => {
  const members = new FilmSeriesMembers();
  await members.record(41, 7, 1_000);
  await members.record(42, 7, 1_000);
  await members.record(41, 8, 2_000);
  await members.record(42, null, 2_000);

  assert.deepEqual(members.membersOf(7), []);
  assert.deepEqual(members.membersOf(8), [41]);
});

test("a failed database write is swallowed and the memory row is kept", async (t) => {
  const { database } = await fixture(t);
  const failing = new Proxy(database, {
    get(target, property) {
      if (property === "run") return async () => { throw new Error("write failed"); };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as AppDatabase;
  const members = new FilmSeriesMembers();
  members.attachDatabase(failing);
  await members.load();

  await members.record(41, 8, 5_000);

  assert.deepEqual(members.get(41), { seriesId: 8, checkedAt: 5_000 });
  assert.equal(await database.get("SELECT 1 AS one FROM film_series_members WHERE tmdb_movie_id = 41"), undefined);
});

test("after a failed write the same answer is written again, not skipped as saved", async (t) => {
  const { database } = await fixture(t);
  let fail = true;
  const flaky = new Proxy(database, {
    get(target, property) {
      if (property === "run") {
        return async (...args: Parameters<AppDatabase["run"]>) => {
          if (fail) throw new Error("write failed");
          return target.run(...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as AppDatabase;
  const members = new FilmSeriesMembers();
  members.attachDatabase(flaky);
  await members.load();

  await members.record(51, 9, 1_000);
  assert.equal(await database.get("SELECT 1 AS one FROM film_series_members WHERE tmdb_movie_id = 51"), undefined);

  fail = false;
  await members.record(51, 9, 2_000);
  assert.deepEqual(
    await database.get("SELECT tmdb_movie_id, series_id, checked_at FROM film_series_members WHERE tmdb_movie_id = 51"),
    { tmdb_movie_id: 51, series_id: 9, checked_at: 2_000 },
  );
  // Once saved, an identical answer inside ninety days is skipped again.
  await members.record(51, 9, 3_000);
  assert.deepEqual(
    await database.get("SELECT checked_at FROM film_series_members WHERE tmdb_movie_id = 51"),
    { checked_at: 2_000 },
  );
});
