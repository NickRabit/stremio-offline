import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MediaResources } from "./media-resources.js";
import { sealRemoteContent } from "./media-server-reference.js";
import { HANDOVER_MAX_AGE_MS, saveHandover, takeHandover } from "./playback-handover.js";

const playing = { userId: "user-a", sid: "tv-a", expiresAt: 10_000_000 };
const idle = { userId: "user-a", sid: "phone-a", expiresAt: 10_000_000 };
const addonStream = { url: "https://debrid.test/resolve/abc?token=secret", addonKey: "torrentio", title: "Film 1080p",
  subtitles: [{ url: "https://subs.test/film.srt", lang: "cs" }] };

const workDir = async (t: test.TestContext) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "handover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test("a source listed by a playing TV is found under the same id after a restart", async (t) => {
  const dir = await workDir(t);
  const before = new MediaResources(() => 1_000);
  const listed = before.publicStream(addonStream, playing);
  await saveHandover(dir, before.snapshot(new Set([playing.sid])), 1_000);

  const after = new MediaResources(() => 20_000);
  assert.throws(() => after.get(listed.sourceId, playing.sid, "source"), { status: 404 }, "a fresh process knows nothing");
  assert.equal(after.restore(await takeHandover(dir, 20_000), () => true), 2);
  assert.equal(after.get(listed.sourceId, playing.sid, "source").stream.url, addonStream.url);
  assert.equal(after.get(listed.subtitles![0].subtitleId, playing.sid, "subtitle").stream.url, addonStream.subtitles[0].url);
  assert.equal(after.publicStream(addonStream, playing).sourceId, listed.sourceId, "listing it again keeps the id");
});

test("a restored source stays bound to its sign-in and goes with a revocation", async (t) => {
  const dir = await workDir(t);
  const before = new MediaResources(() => 1_000);
  const listed = before.publicStream(addonStream, playing);
  await saveHandover(dir, before.snapshot(new Set([playing.sid])), 1_000);
  const after = new MediaResources(() => 2_000);
  after.restore(await takeHandover(dir, 2_000), () => true);
  assert.throws(() => after.get(listed.sourceId, idle.sid, "source"), { status: 404 });
  after.revokeUser(playing.userId);
  assert.throws(() => after.get(listed.sourceId, playing.sid, "source"), { status: 404 });
});

test("only the sign-ins that play are kept, and no media claim, internal claim or media-server row", () => {
  const registry = new MediaResources(() => 1_000);
  registry.publicStream(addonStream, idle);
  const listed = registry.publicStream(addonStream, playing);
  registry.mediaStream(addonStream, playing);
  registry.claimInternal({ url: "https://download.test/file.mkv" }, 60_000);
  const sealed = sealRemoteContent({
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
    connectionId: `mconn_${"a".repeat(32)}`, libraryId: `rlib_${"b".repeat(32)}`, generation: 2, mediaSourceId: "source-1",
    owner: { ...playing, secretStamp: "c".repeat(64) },
  });
  registry.publicStream({ url: sealed }, playing);
  const rows = registry.snapshot(new Set([playing.sid]));
  assert.deepEqual(rows.map((row) => row.id).sort(), [listed.sourceId, listed.subtitles![0].subtitleId].sort());
  assert.ok(rows.every((row) => row.scope !== "media" && row.owner.sid === playing.sid));
});

test("an account the restart no longer accepts, or an expired row, gets nothing back", () => {
  const before = new MediaResources(() => 1_000);
  before.publicStream(addonStream, playing);
  const rows = before.snapshot(new Set([playing.sid]));
  assert.equal(new MediaResources(() => 2_000).restore(rows, () => false), 0);
  assert.equal(new MediaResources(() => 1_000 + 31 * 60_000).restore(rows, () => true), 0, "a listing lives 30 minutes");
});

test("nothing is written when nobody plays, and the file is private and read only once", async (t) => {
  const dir = await workDir(t);
  assert.equal(await saveHandover(dir, [], 1_000), false);
  await assert.rejects(stat(path.join(dir, "playback-handover.json")));

  const registry = new MediaResources(() => 1_000);
  registry.publicStream(addonStream, playing);
  assert.equal(await saveHandover(dir, registry.snapshot(new Set([playing.sid])), 1_000), true);
  const file = path.join(dir, "playback-handover.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await takeHandover(dir, 2_000)).length, 2);
  assert.deepEqual(await takeHandover(dir, 2_000), [], "it is deleted once read");
});

test("a stale, future, foreign or broken file is deleted and ignored", async (t) => {
  const dir = await workDir(t);
  const file = path.join(dir, "playback-handover.json");
  const registry = new MediaResources(() => 1_000);
  registry.publicStream(addonStream, playing);
  const rows = registry.snapshot(new Set([playing.sid]));
  for (const [savedAt, now] of [[1_000, 1_000 + HANDOVER_MAX_AGE_MS + 1], [5_000, 1_000]]) {
    await saveHandover(dir, rows, savedAt);
    assert.deepEqual(await takeHandover(dir, now), []);
    await assert.rejects(readFile(file));
  }
  for (const body of ["{", JSON.stringify({ version: 99, savedAt: 1_000, rows }), JSON.stringify({ version: 1, savedAt: 1_000, rows: [{ id: 1 }] })]) {
    await writeFile(file, body);
    assert.deepEqual(await takeHandover(dir, 1_000), []);
    await assert.rejects(readFile(file));
  }
});

test("a temp copy left by a cut write is removed on the next start", async (t) => {
  const dir = await workDir(t);
  const temp = path.join(dir, "playback-handover.json.tmp");
  await writeFile(temp, "{\"rows\":[]}");
  assert.deepEqual(await takeHandover(dir, 1_000), []);
  await assert.rejects(stat(temp));
});

test("a snapshot that cannot be read is still deleted", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const dir = await workDir(t);
  const file = path.join(dir, "playback-handover.json");
  await writeFile(file, "{}", { mode: 0o000 });
  assert.deepEqual(await takeHandover(dir, 1_000), []);
  await assert.rejects(stat(file));
});
