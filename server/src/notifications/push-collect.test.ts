import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AddonRecord } from "../types.js";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
import type { AccessDeps } from "./access.js";
import { PushCollector } from "./push-collect.js";
import { textFor } from "./render.js";
import { NotificationStore, type DestinationRow } from "./store.js";
import type { NotificationKind, NotificationRecipient } from "./types.js";

const OWNER = "usr_owner";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const ENDPOINT = "https://fcm.googleapis.com/send/collector";

interface Fixture {
  database: AppDatabase;
  store: NotificationStore;
  collector: PushCollector;
  destination: DestinationRow;
  addons: AddonRecord[];
  setNow(value: number): void;
  setRestricted(value: boolean): void;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "push-collect-"));
  const database = await openAppDatabase({ dataDir: dir });
  let now = NOW;
  let restricted = false;
  const users: NotificationRecipient[] = [{ id: OWNER, role: "user" }];
  const addons: AddonRecord[] = [];
  t.after(async () => {
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });
  await database.run(
    "INSERT INTO notification_destinations (id, owner, kind, detail, topic, endpoint, data, disabled_reason, created_at) VALUES ('push-1', ?, 'push', 'titles', NULL, ?, ?, NULL, ?)",
    [OWNER, ENDPOINT, JSON.stringify({ p256dh: "p", auth: "a", origin: "https://example.test" }), new Date(NOW).toISOString()],
  );
  const store = new NotificationStore({
    database,
    users: () => users,
    now: () => now,
    timeZone: () => "UTC",
  });
  await store.load();
  const access: AccessDeps = {
    users: () => users,
    prefsFor: (id) => store.prefsFor(id),
    addons: () => addons,
    libraries: () => [],
  };
  const collector = new PushCollector({
    database,
    store,
    access,
    language: () => "en",
    now: () => now,
    timeZone: () => "UTC",
    restricted: () => restricted,
  });
  return {
    database,
    store,
    collector,
    destination: (await store.destinationRow("push-1"))!,
    addons,
    setNow(value) { now = value; },
    setRestricted(value) { restricted = value; },
  };
}

async function candidate(
  value: Fixture,
  kind: NotificationKind,
  dedupe: string,
  subject: Record<string, unknown>,
  createdAt = NOW,
): Promise<string> {
  await value.database.batch(value.store.stage([{ kind, recipient: OWNER, dedupeKey: dedupe, subject }]));
  const row = await value.database.get<{ id: string }>(
    "SELECT d.id FROM notification_deliveries d JOIN notification_delivery_events de ON de.delivery_id = d.id JOIN notification_events e ON e.id = de.event_id WHERE e.dedupe_key = ? LIMIT 1",
    [dedupe],
  );
  assert.ok(row);
  await value.database.run(
    "UPDATE notification_deliveries SET state = 'dispatching', attempts = 1, created_at = ?, due_at = ? WHERE id = ?",
    [new Date(createdAt).toISOString(), new Date(createdAt).toISOString(), row.id],
  );
  return row.id;
}

test("collector returns one oldest batch per call and keeps the next queued", async (t) => {
  const value = await fixture(t);
  const first = await candidate(value, "episode.released", "episode-1", {
    name: "First Show", season: 1, episode: 2,
  }, NOW - 1000);
  await candidate(value, "download.failed", "download-1", {
    title: "A Movie",
  }, NOW);

  assert.deepEqual(await value.collector.collect(value.destination), {
    id: first,
    title: "Stremio Offline",
    body: "First Show S01E02 is out",
    open: "following",
  });
  assert.deepEqual(await value.collector.collect(value.destination), {
    id: (await value.database.get<{ id: string }>("SELECT id FROM notification_deliveries WHERE kind = 'download.failed'"))!.id,
    title: "Stremio Offline",
    body: "A Movie could not be downloaded",
    open: "downloads",
  });
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM notification_deliveries WHERE state = 'sent'",
  ))!.count, 2);
});

test("collectAll catches up on batches a missed wake left behind, oldest first and capped", async (t) => {
  const value = await fixture(t);
  const ids: string[] = [];
  for (let index = 0; index < 7; index += 1) {
    ids.push(await candidate(value, "episode.released", `catch-up-${index}`, {
      name: `Show ${index}`,
    }, NOW - 10_000 + index));
  }
  const first = await value.collector.collectAll(value.destination);
  assert.deepEqual(first.map((message) => message.id), ids.slice(0, 5));
  const rest = await value.collector.collectAll(value.destination);
  assert.deepEqual(rest.map((message) => message.id), ids.slice(5));
  assert.deepEqual(await value.collector.collectAll(value.destination), []);
});

test("concurrent collections are serialized and take different batches", async (t) => {
  const value = await fixture(t);
  const first = await candidate(value, "episode.released", "concurrent-one", {
    name: "First",
  }, NOW - 1000);
  const second = await candidate(value, "episode.released", "concurrent-two", {
    name: "Second",
  }, NOW);
  const collected = await Promise.all([
    value.collector.collect(value.destination),
    value.collector.collect(value.destination),
  ]);
  assert.deepEqual(collected.map((message) => message?.id).sort(), [first, second].sort());
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM notification_deliveries WHERE state = 'sent'",
  ))?.count, 2);
});

test("collector drops lost access and returns the next eligible batch", async (t) => {
  const value = await fixture(t);
  await candidate(value, "episode.released", "lost", {
    name: "Hidden", addonKey: "removed",
  }, NOW - 1000);
  await candidate(value, "episode.released", "visible", {
    name: "Visible",
  }, NOW);

  assert.equal((await value.collector.collect(value.destination))?.body, "Visible is out");
  assert.deepEqual(await value.database.all<{ state: string }>(
    "SELECT state FROM notification_deliveries ORDER BY created_at",
  ), [{ state: "dropped" }, { state: "sent" }]);
});

test("collector holds a non-urgent batch through quiet hours", async (t) => {
  const value = await fixture(t);
  const prefs = value.store.prefsFor(OWNER);
  prefs.quiet = { from: "12:05", to: "13:00" };
  await value.store.savePrefs(OWNER, prefs);
  const id = await candidate(value, "episode.released", "quiet", { name: "Quiet" });
  value.setNow(Date.parse("2026-11-30T12:05:00.000Z"));

  assert.equal(await value.collector.collect(value.destination), null);
  assert.deepEqual(await value.database.get<{ state: string; due_at: string }>(
    "SELECT state, due_at FROM notification_deliveries WHERE id = ?",
    [id],
  ), { state: "waiting", due_at: "2026-11-30T13:00:00.000Z" });
});

test("plain destinations open Home, a queued test comes first, and restricted mode returns nothing", async (t) => {
  const value = await fixture(t);
  await value.database.run("UPDATE notification_destinations SET detail = 'plain' WHERE id = 'push-1'");
  const plain = (await value.store.destinationRow("push-1"))!;
  await candidate(value, "episode.released", "plain", { name: "Plain Show" });
  value.collector.queueTest(plain.id);
  const test = await value.collector.collect(plain);
  assert.match(test!.id, /^test-/);
  assert.equal(test?.title, "Stremio Offline");
  assert.equal(test?.body, textFor("notify.test", "en"));
  assert.equal(test?.open, "home");
  const message = await value.collector.collect(plain);
  assert.equal(message?.title, "Stremio Offline");
  assert.equal(message?.body, "A new episode is out");
  assert.equal(message?.open, "home");
  value.setRestricted(true);
  await candidate(value, "episode.released", "restricted", { name: "Restricted" });
  assert.equal(await value.collector.collect(plain), null);
});
