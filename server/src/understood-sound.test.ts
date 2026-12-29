import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { MediaInfo } from "./probe.js";
import { openAppDatabase } from "./storage/app-database.js";
import { UnderstoodSoundStore, withUnderstoodSound } from "./understood-sound.js";

const ADA = "usr_00000001", BOB = "usr_00000002";

const setup = async (t: TestContext) => {
  const directory = await mkdtemp(path.join(tmpdir(), "understood-sound-"));
  const database = await openAppDatabase({ dataDir: directory });
  const store = new UnderstoodSoundStore();
  store.attachDatabase(database);
  t.after(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { store, database };
};

test("an understood sound belongs to one account, one source and one sound", async (t) => {
  const { store } = await setup(t);
  await store.say(ADA, "film", 1);
  assert.deepEqual([...await store.of(ADA, "film")], [1]);
  assert.equal((await store.of(BOB, "film")).size, 0);
  assert.equal((await store.of(ADA, "other")).size, 0);
  await store.say(ADA, "film", 1);
  await store.say(ADA, "film", 0);
  assert.deepEqual(new Set(await store.of(ADA, "film")), new Set([0, 1]));
  await store.forget(ADA, "film", 1);
  assert.deepEqual([...await store.of(ADA, "film")], [0]);
});

test("account deletion removes only what that account said", async (t) => {
  const { store, database } = await setup(t);
  await store.say(ADA, "film", 0);
  await store.say(BOB, "film", 0);
  await store.deleteUser(ADA);
  assert.deepEqual(await database.all("SELECT user_id FROM understood_sound", []), [{ user_id: BOB }]);
});

test("without a database nothing is remembered and nothing fails", async () => {
  const store = new UnderstoodSoundStore();
  await store.say(ADA, "film", 0);
  assert.equal((await store.of(ADA, "film")).size, 0);
});

test("what the viewer said marks only a sound without a language, and names none", () => {
  const info: MediaInfo = { container: "mp4", subtitleTracks: [], audioTracks: [{ index: 0, codec: "aac", language: "en" }, { index: 1, codec: "aac" }, { index: 2, codec: "aac" }] };
  const said = withUnderstoodSound(info, new Set([0, 1, 7]));
  assert.deepEqual(said.audioTracks, [
    { index: 0, codec: "aac", language: "en" }, { index: 1, codec: "aac", said: true }, { index: 2, codec: "aac" },
  ]);
  assert.equal(info.audioTracks[1]!.said, undefined, "what was read stays as it was read");
  assert.equal(withUnderstoodSound(info, undefined), info);
  assert.equal(withUnderstoodSound(undefined, new Set([0])), undefined);
});
