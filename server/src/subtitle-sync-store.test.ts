import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { openAppDatabase } from "./storage/app-database.js";
import { SYNC_ALGORITHM } from "./subtitle-sync.js";
import { SUBTITLE_SYNC_CACHE_MS, SubtitleSyncStore, type SubtitleSyncKey } from "./subtitle-sync-store.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 20);

const key = (over: Partial<SubtitleSyncKey> = {}): SubtitleSyncKey => ({
  userId: "usr_00000001",
  subtitleHash: "subtitle-hash",
  sourceKey: "source-key",
  audioStream: 0,
  ...over,
});

const setup = async (t: TestContext) => {
  const directory = await mkdtemp(path.join(tmpdir(), "subtitle-sync-store-"));
  const database = await openAppDatabase({ dataDir: directory });
  const clock = { value: NOW };
  const store = new SubtitleSyncStore(() => clock.value);
  await store.attachDatabase(database);
  t.after(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { database, store, clock };
};

test("the subtitle sync cache stores and reads each outcome once", async (t) => {
  const { store } = await setup(t);
  assert.equal(await store.get(key()), undefined);
  await store.put(key(), { outcome: "shifted", shift: 1.234, stretch: 25 / 23.976 });
  assert.deepEqual(await store.get(key()), { outcome: "shifted", shift: 1.234, stretch: 25 / 23.976 });
  await store.put(key(), { outcome: "inStep" });
  assert.deepEqual(await store.get(key()), { outcome: "shifted", shift: 1.234, stretch: 25 / 23.976 });
  await store.put(key({ subtitleHash: "other" }), { outcome: "unsure" });
  assert.deepEqual(await store.get(key({ subtitleHash: "other" })), { outcome: "unsure" });
});

test("a cache row from another measurement algorithm is ignored", async (t) => {
  const { store, database } = await setup(t);
  await database.run(
    "INSERT INTO subtitle_sync (user_id, algorithm, subtitle_hash, source_key, audio_stream, outcome, shift_ms, stretch, measured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [key().userId, SYNC_ALGORITHM + 1, key().subtitleHash, key().sourceKey, key().audioStream, "shifted", 1234, 1, NOW],
  );
  assert.equal(await store.get(key()), undefined);
});

test("account deletion removes all of that account's sync rows", async (t) => {
  const { store, database } = await setup(t);
  await store.put(key(), { outcome: "inStep" });
  await store.put(key({ userId: "usr_00000002" }), { outcome: "unsure" });
  await store.deleteUser("usr_00000001");
  assert.equal(await store.get(key()), undefined);
  assert.deepEqual(await store.get(key({ userId: "usr_00000002" })), { outcome: "unsure" });
  assert.equal((await database.all("SELECT 1 FROM subtitle_sync")).length, 1);
});

test("pruning removes rows older than the retention age", async (t) => {
  const { store, clock, database } = await setup(t);
  await store.put(key({ subtitleHash: "old" }), { outcome: "inStep" });
  clock.value += DAY;
  await store.put(key({ subtitleHash: "new" }), { outcome: "unsure" });
  clock.value += SUBTITLE_SYNC_CACHE_MS;
  await store.pruneOlderThan(SUBTITLE_SYNC_CACHE_MS);
  const rows = await database.all<{ subtitle_hash: string }>("SELECT subtitle_hash FROM subtitle_sync");
  assert.deepEqual(rows.map((row) => row.subtitle_hash), ["new"]);
});

test("without a database the sync cache is a no-op", async () => {
  const store = new SubtitleSyncStore(() => NOW);
  await store.put(key(), { outcome: "inStep" });
  assert.equal(await store.get(key()), undefined);
  await store.deleteUser("usr_00000001");
  await store.pruneOlderThan(SUBTITLE_SYNC_CACHE_MS);
});
