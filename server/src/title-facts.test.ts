import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase, type AppDatabase } from "./storage/app-database.js";
import { genreKeys, TitleFactsStore, TMDB_GENRE_KEYS } from "./title-facts.js";

const DAY_MS = 24 * 60 * 60_000;

test("TMDB genres map to sorted, deduplicated language-free keys", () => {
  assert.equal(TMDB_GENRE_KEYS[28], "action");
  assert.equal(TMDB_GENRE_KEYS[10768], "warPolitics");
  assert.deepEqual(genreKeys([35, 28, 999_999, 35, "28", null]), ["action", "comedy"]);
  assert.deepEqual(genreKeys("35"), []);
});

test("title facts survive a database restart", async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "title-facts-"));
  let database = await openAppDatabase({ dataDir });
  t.after(async () => {
    await database.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  });
  const first = new TitleFactsStore();
  first.attachDatabase(database);
  await first.load();
  await first.record("movie", 314, { genres: ["action", "comedy"], runtime: 101 }, 1_000);
  await first.record("series", 315, { genres: ["drama"] }, 2_000);
  await database.close();

  database = await openAppDatabase({ dataDir });
  const restarted = new TitleFactsStore();
  restarted.attachDatabase(database);
  await restarted.load();
  assert.deepEqual(restarted.get("movie", 314), { genres: ["action", "comedy"], runtime: 101 });
  assert.deepEqual(restarted.get("series", 315), { genres: ["drama"] });
  assert.equal(restarted.due("movie", 314, 2_000), false);
});

function fakeDatabase() {
  let fail = false;
  let writes = 0;
  const database = {
    info: { file: "", sqliteVersion: "", journalMode: "wal", schemaVersion: 21 },
    state: "open",
    async run() {
      writes += 1;
      if (fail) throw new Error("disk is full");
      return { changes: 1, lastInsertRowid: 0 };
    },
    async get() { return undefined; },
    async all() { return []; },
    async batch() { return []; },
    async close() {},
  } as AppDatabase;
  return {
    database,
    writes: () => writes,
    fail(value: boolean) { fail = value; },
  };
}

test("unchanged facts are not written until they are due", async () => {
  const fake = fakeDatabase();
  const store = new TitleFactsStore();
  store.attachDatabase(fake.database);
  await store.load();
  const facts = { genres: ["comedy", "drama"], runtime: 95 };

  await store.record("movie", 7, facts, 1_000);
  await store.record("movie", 7, facts, 2_000);
  assert.equal(fake.writes(), 1);

  await store.record("movie", 7, facts, 1_000 + 90 * DAY_MS + 1);
  assert.equal(fake.writes(), 2);
});

test("a failed facts write is retried even when the answer is unchanged", async () => {
  const fake = fakeDatabase();
  fake.fail(true);
  const store = new TitleFactsStore();
  store.attachDatabase(fake.database);
  await store.load();
  const facts = { genres: ["action"] };

  await store.record("movie", 8, facts, 1_000);
  fake.fail(false);
  await store.record("movie", 8, facts, 2_000);

  assert.equal(fake.writes(), 2);
  assert.deepEqual(store.get("movie", 8), facts);
});
