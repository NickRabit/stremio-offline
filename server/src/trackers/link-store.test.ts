import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { MediaServerSecrets } from "../media-server-secrets.js";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
import { TrackerSecrets } from "../tracker-secrets.js";
import { TrackerLinkStore } from "./link-store.js";
import type { TrackerLink, TrackerTokens } from "./types.js";

const tokens = (label = "one"): TrackerTokens => ({
  accessToken: `access-${label}`,
  refreshToken: `refresh-${label}`,
  expiresAt: "2026-01-01T00:00:00.000Z",
});

const link = (secretRef = ""): TrackerLink => ({
  userId: "usr_00000001",
  provider: "trakt",
  serviceUserId: "trakt-user",
  serviceUserName: "ada",
  secretRef,
  expiresAt: "2026-01-01T00:00:00.000Z",
  state: "ok",
  linkedAt: "2025-12-01T00:00:00.000Z",
});

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), "tracker-link-store-"));
  const databases: AppDatabase[] = [];
  let database = await openAppDatabase({ dataDir: root });
  databases.push(database);
  const keyFile = path.join(root, "media-server.key");
  await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  const secrets = new TrackerSecrets(path.join(root, "tracker-secrets"), keyFile);
  const store = new TrackerLinkStore(secrets);
  store.attachDatabase(database);
  t.after(async () => {
    for (const opened of databases.reverse()) await opened.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    keyFile,
    secrets,
    store,
    get database() { return database; },
    async reopen() {
      await database.close();
      database = await openAppDatabase({ dataDir: root });
      databases.push(database);
      const restarted = new TrackerLinkStore(secrets);
      restarted.attachDatabase(database);
      return restarted;
    },
  };
}

test("save survives a reload and tokens decrypt with the saved binding", async (t) => {
  const state = await fixture(t);
  await state.store.save(link(), tokens());
  const ref = state.store.link("usr_00000001", "trakt")!.secretRef;
  assert.match(ref, /^msecret_/);
  const restarted = await state.reopen();
  await restarted.load();
  assert.deepEqual(restarted.link("usr_00000001", "trakt"), { ...link(ref) });
  assert.deepEqual(await restarted.tokens("usr_00000001", "trakt"), tokens());
});

test("a row without sync loads and setSync round-trips", async (t) => {
  const state = await fixture(t);
  await state.store.save(link(), tokens());
  assert.equal(state.store.link("usr_00000001", "trakt")?.sync, undefined);
  await state.store.setSync("usr_00000001", "trakt", {
    at: "2026-01-02T00:00:00.000Z",
    moviesWatchedAt: "2026-01-01T00:00:00.000Z",
    imported: 3,
    skipped: 1,
  });
  const restarted = await state.reopen();
  await restarted.load();
  assert.deepEqual(restarted.link("usr_00000001", "trakt")?.sync, {
    at: "2026-01-02T00:00:00.000Z",
    moviesWatchedAt: "2026-01-01T00:00:00.000Z",
    imported: 3,
    skipped: 1,
  });
});

test("a malformed sync field is dropped without dropping the link", async (t) => {
  const state = await fixture(t);
  await state.store.save(link(), tokens());
  const row = await state.database.get<{ data: string }>("SELECT data FROM tracker_links");
  await state.database.run("UPDATE tracker_links SET data = ?", [
    JSON.stringify({ ...JSON.parse(row!.data), sync: { at: 1, imported: "many" } }),
  ]);
  const restarted = await state.reopen();
  await restarted.load();
  assert.equal(restarted.link("usr_00000001", "trakt")?.serviceUserName, "ada");
  assert.equal(restarted.link("usr_00000001", "trakt")?.sync, undefined);
});

test("replaceTokens is on disk before it resolves", async (t) => {
  const state = await fixture(t);
  await state.store.save(link(), tokens());
  await state.store.replaceTokens("usr_00000001", "trakt", tokens("two"));
  const row = await state.database.get<{ data: string }>("SELECT data FROM tracker_links WHERE user_id = ?", ["usr_00000001"]);
  assert.equal(JSON.parse(row!.data).expiresAt, "2026-01-01T00:00:00.000Z");
  assert.match(JSON.parse(row!.data).secretRef, /^msecret_/);
  assert.deepEqual(await state.secrets.get({
    userId: "usr_00000001",
    provider: "trakt",
    serviceUserId: "trakt-user",
  }, JSON.parse(row!.data).secretRef).then(JSON.parse), tokens("two"));
});

test("remove deletes the row and its vault entry", async (t) => {
  const state = await fixture(t);
  await state.store.save(link(), tokens());
  const ref = state.store.link("usr_00000001", "trakt")!.secretRef;
  await state.store.remove("usr_00000001", "trakt");
  assert.equal(await state.database.get("SELECT user_id FROM tracker_links"), undefined);
  await assert.rejects(state.secrets.get({ userId: "usr_00000001", provider: "trakt", serviceUserId: "trakt-user" }, ref), { code: "secret-unavailable" });
});

test("load removes only unreferenced tracker envelopes", async (t) => {
  const state = await fixture(t);
  await state.store.save(link(), tokens());
  const bound = state.store.link("usr_00000001", "trakt")!.secretRef;
  const orphan = await state.secrets.put({
    userId: "usr_00000002",
    provider: "trakt",
    serviceUserId: "trakt-user-2",
  }, JSON.stringify(tokens("orphan")));
  const media = new MediaServerSecrets(path.join(state.root, "media-server-secrets"), state.keyFile);
  const mediaRef = await media.put({
    connectionId: "mconn_11111111111111111111111111111111",
    provider: "jellyfin",
    serverId: "server",
    accountId: "account",
  }, "media-token");
  const restarted = await state.reopen();
  await restarted.load();
  assert.deepEqual(await state.secrets.references(), [bound]);
  assert.deepEqual(await media.references(), [mediaRef]);
  await assert.rejects(state.secrets.get({ userId: "usr_00000002", provider: "trakt", serviceUserId: "trakt-user-2" }, orphan), { code: "secret-unavailable" });
});

test("a malformed link row is left out without stopping the load or deleting secrets", async (t) => {
  const state = await fixture(t);
  await state.store.save(link(), tokens());
  const bound = state.store.link("usr_00000001", "trakt")!.secretRef;
  const other = await state.secrets.put({ userId: "usr_00000002", provider: "trakt", serviceUserId: "trakt-user-2" }, JSON.stringify(tokens("two")));
  await state.database.run("INSERT INTO tracker_links (user_id, provider, data) VALUES (?, ?, ?)", ["usr_00000002", "trakt", "{\"broken\":true}"]);
  const restarted = await state.reopen();
  await restarted.load();
  assert.ok(restarted.link("usr_00000001", "trakt"));
  assert.equal(restarted.link("usr_00000002", "trakt"), undefined);
  assert.deepEqual((await state.secrets.references()).sort(), [bound, other].sort());
});
