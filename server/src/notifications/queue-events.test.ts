import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  DownloadJob,
  QueueJobTransition,
  QueueNotice,
  QueueNotificationStage,
} from "../downloads.js";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
import { createQueueNotifier } from "./queue-events.js";
import { NotificationStore } from "./store.js";
import { defaultPrefs, type NotificationRecipient } from "./types.js";

const ADMIN = "usr_admin";
const OWNER = "usr_owner";
const OTHER = "usr_other";
const CHILD = "usr_child";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");

interface Fixture {
  database: AppDatabase;
  store: NotificationStore;
  users: NotificationRecipient[];
  stage(
    transitions?: QueueJobTransition[],
    notices?: QueueNotice[],
  ): Promise<QueueNotificationStage>;
}

const job = (id: string, status: DownloadJob["status"] = "completed", extra: Partial<DownloadJob> = {}): DownloadJob => ({
  id,
  title: `Job ${id}`,
  status,
  target: `${id}.mkv`,
  received: 1,
  speed: 0,
  createdAt: "2026-11-30T10:00:00.000Z",
  updatedAt: "2026-11-30T11:00:00.000Z",
  ...extra,
});

const transition = (
  value: DownloadJob,
  owner = OWNER,
  failureSeq?: number,
): QueueJobTransition => ({
  job: value,
  owner,
  status: value.status === "failed" ? "failed" : "completed",
  ...(failureSeq === undefined ? {} : { failureSeq }),
});

async function fixture(
  t: TestContext,
  options: {
    users?: NotificationRecipient[];
    destinations?: Array<{ owner: string; disabledReason?: string | null }>;
    prefs?: Array<{ owner: string; data: unknown }>;
    followAddonKey?: (followId: string) => string | undefined;
  } = {},
): Promise<Fixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "queue-events-"));
  const database = await openAppDatabase({ dataDir: dir });
  const users = options.users ?? [{ id: OWNER, role: "user" }];
  let sequence = 0;
  t.after(async () => {
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });
  for (const [index, destination] of (options.destinations ?? [{ owner: OWNER }]).entries()) {
    await database.run(
      "INSERT INTO notification_destinations (id, owner, kind, detail, disabled_reason, created_at) VALUES (?, ?, 'ntfy', 'titles', ?, ?)",
      [`dest-${index}`, destination.owner, destination.disabledReason ?? null, new Date(NOW).toISOString()],
    );
  }
  for (const pref of options.prefs ?? []) {
    await database.run(
      "INSERT INTO notification_prefs (owner, data, updated_at) VALUES (?, ?, ?)",
      [pref.owner, JSON.stringify(pref.data), new Date(NOW).toISOString()],
    );
  }
  const store = new NotificationStore({
    database,
    users: () => users,
    now: () => NOW,
    timeZone: () => "UTC",
    newId: () => `generated-${++sequence}`,
  });
  await store.load();
  const notifier = createQueueNotifier({
    store,
    users: () => users,
    followAddonKey: options.followAddonKey ?? (() => undefined),
  });
  return {
    database,
    store,
    users,
    async stage(transitions = [], notices = []) {
      const staged = notifier.stage({ transitions, notices });
      if (staged.statements.length) await database.batch(staged.statements);
      staged.committed();
      return staged;
    },
  };
}

async function eventRows(database: AppDatabase, owner?: string) {
  return await database.all<{
    owner: string;
    kind: string;
    subject: string;
    dedupe_key: string;
  }>(
    `SELECT owner, kind, subject, dedupe_key FROM notification_events${owner ? " WHERE owner = ?" : ""} ORDER BY owner, kind, dedupe_key`,
    owner ? [owner] : [],
  );
}

test("manual completion is written only when the owner wants it", async (t) => {
  const { store, stage, database } = await fixture(t);
  const completed = job("manual", "completed", { ownerUserId: OWNER });

  const off = await stage([transition(completed)]);
  assert.deepEqual(off.statements, []);
  assert.deepEqual(await eventRows(database), []);

  const prefs = defaultPrefs(false);
  prefs.events["download.completed"] = true;
  await store.savePrefs(OWNER, prefs);
  const on = await stage([transition(completed)]);
  assert.ok(on.statements.length > 0);
  assert.deepEqual((await eventRows(database)).map((row) => [row.owner, row.kind, row.dedupe_key]), [
    [OWNER, "download.completed", "completed:manual"],
  ]);

  prefs.events["download.completed"] = false;
  await store.savePrefs(OWNER, prefs);
  const disabled = await stage([transition(job("manual-2"))]);
  assert.deepEqual(disabled.statements, []);
  assert.equal((await eventRows(database)).length, 1);
});

test("a completed follow job writes episode.downloaded with its add-on key", async (t) => {
  const { stage, database } = await fixture(t, {
    followAddonKey: (id) => id === "follow-1" ? "addon-key" : undefined,
  });
  const followed = job("followed", "completed", {
    ownerUserId: OWNER,
    media: {
      kind: "episode",
      id: "tt123",
      season: 2,
      episode: 4,
      episodeTitle: "The Fourth",
    },
    follow: { followId: "follow-1", episodeKey: "2:4", intent: "intent" },
  });

  await stage([transition(followed)]);
  const rows = await eventRows(database);
  assert.deepEqual(rows.map((row) => row.kind), ["episode.downloaded"]);
  assert.deepEqual(JSON.parse(rows[0]!.subject), {
    jobId: "followed",
    sourceOwner: OWNER,
    title: "Job followed",
    libraryId: null,
    media: { kind: "episode", metaId: "tt123", season: 2, episode: 4, episodeTitle: "The Fourth" },
    follow: { followId: "follow-1", episodeKey: "2:4", addonKey: "addon-key" },
  });
});

test("failed follow jobs are silent and manual failure bookkeeping follows wanted events", async (t) => {
  const { store, stage, database } = await fixture(t);
  const followed = job("follow-failed", "failed", {
    ownerUserId: OWNER,
    errorKey: "err.source",
    follow: { followId: "follow-1", episodeKey: "1:1", intent: "intent" },
  });
  const noFollow = await stage([transition(followed, OWNER, 1)]);
  assert.deepEqual(noFollow.failuresNotified, []);
  assert.deepEqual(noFollow.statements, []);

  const failed = job("manual-failed", "failed", { ownerUserId: OWNER, errorKey: "err.disk" });
  const wanted = await stage([transition(failed, OWNER, 1)]);
  assert.deepEqual(wanted.failuresNotified, ["manual-failed"]);
  assert.deepEqual((await eventRows(database)).map((row) => [row.kind, row.dedupe_key]), [
    ["download.failed", "failed:manual-failed:1"],
  ]);

  const prefs = defaultPrefs(false);
  prefs.events["download.failed"] = false;
  await store.savePrefs(OWNER, prefs);
  const unwanted = await stage([transition(job("manual-failed-2", "failed", {
    ownerUserId: OWNER,
    errorKey: "err.disk",
  }), OWNER, 1)]);
  assert.deepEqual(unwanted.failuresNotified, []);
});

test("an administrator following all accounts receives another owner's failure", async (t) => {
  const users: NotificationRecipient[] = [
    { id: ADMIN, role: "admin" },
    { id: OWNER, role: "user" },
  ];
  const adminPrefs = defaultPrefs(true);
  adminPrefs.allAccounts = true;
  const { stage, database } = await fixture(t, {
    users,
    destinations: [{ owner: ADMIN }, { owner: OWNER }],
    prefs: [{ owner: ADMIN, data: adminPrefs }],
  });
  const failed = job("another-owner", "failed", { ownerUserId: OWNER, errorKey: "err.disk" });

  await stage([transition(failed, OWNER, 1)]);
  const rows = await eventRows(database);
  assert.deepEqual(rows.map((row) => row.owner).sort(), [ADMIN, OWNER]);
  assert.equal(JSON.parse(rows.find((row) => row.owner === ADMIN)!.subject).sourceOwner, OWNER);
});

test("a finished run gives owners their counts and administrators the totals", async (t) => {
  const users: NotificationRecipient[] = [
    { id: ADMIN, role: "admin" },
    { id: OWNER, role: "user" },
    { id: OTHER, role: "user" },
    { id: CHILD, role: "user", child: true },
  ];
  const ownerPrefs = defaultPrefs(false);
  ownerPrefs.events["queue.finished"] = true;
  const adminPrefs = defaultPrefs(true);
  adminPrefs.events["queue.finished"] = true;
  const { stage, database } = await fixture(t, {
    users,
    destinations: [{ owner: ADMIN }, { owner: OWNER }, { owner: CHILD }],
    prefs: [
      { owner: ADMIN, data: adminPrefs },
      { owner: OWNER, data: ownerPrefs },
    ],
  });

  await stage([], [{
    kind: "finished",
    drainId: "drain-1",
    completed: [{ id: "one", owner: OWNER }, { id: "two", owner: OTHER }],
    failed: [{ id: "three", owner: OWNER }, { id: "four", owner: CHILD }],
  }]);
  const rows = await eventRows(database);
  assert.deepEqual(rows.map((row) => [row.owner, JSON.parse(row.subject)]), [
    [ADMIN, { drainId: "drain-1", completed: 2, failed: 2 }],
    [OWNER, { drainId: "drain-1", completed: 1, failed: 1 }],
  ]);
});

test("halt bookkeeping survives a reload and releases exactly once", async (t) => {
  const users: NotificationRecipient[] = [{ id: ADMIN, role: "admin" }];
  const { stage, database, store, users: fixtureUsers } = await fixture(t, {
    users,
    destinations: [{ owner: ADMIN }],
  });

  const halted = await stage([], [{ kind: "halted", at: "2026-11-30T12:00:00.000Z" }]);
  assert.equal(halted.statements.filter((statement) => statement.sql.includes("notification_halt")).length, 1);
  assert.deepEqual(await database.all("SELECT started_at FROM notification_halt"), [
    { started_at: "2026-11-30T12:00:00.000Z" },
  ]);
  assert.equal((await eventRows(database)).filter((row) => row.kind === "queue.halted").length, 1);

  const duplicate = await stage([], [{ kind: "halted", at: "2026-11-30T12:00:00.000Z" }]);
  assert.deepEqual(duplicate.statements, []);

  const restarted = new NotificationStore({
    database,
    users: () => fixtureUsers,
    now: () => NOW,
    timeZone: () => "UTC",
  });
  await restarted.load();
  assert.equal(restarted.haltStartedAt(), "2026-11-30T12:00:00.000Z");
  assert.equal(store.haltStartedAt(), "2026-11-30T12:00:00.000Z");
  const restartedNotifier = createQueueNotifier({
    store: restarted,
    users: () => fixtureUsers,
    followAddonKey: () => undefined,
  });
  const afterRestartHalt = restartedNotifier.stage({
    transitions: [],
    notices: [{ kind: "halted", at: "2026-11-30T13:00:00.000Z" }],
  });
  assert.deepEqual(afterRestartHalt.statements, []);

  const resumed = restartedNotifier.stage({ transitions: [], notices: [{ kind: "resumed" }] });
  assert.ok(resumed.statements.length > 0);
  await database.batch(resumed.statements);
  resumed.committed();
  assert.deepEqual(await database.all("SELECT started_at FROM notification_halt"), []);
  assert.equal((await eventRows(database)).filter((row) => row.kind === "queue.resumed").length, 1);
});

test("an unavailable store stages nothing", () => {
  const store = new NotificationStore({
    database: undefined,
    users: () => [{ id: ADMIN, role: "admin" }],
    now: () => NOW,
    timeZone: () => "UTC",
  });
  const notifier = createQueueNotifier({
    store,
    users: () => [{ id: ADMIN, role: "admin" }],
    followAddonKey: () => undefined,
  });
  const staged = notifier.stage({
    transitions: [transition(job("failed", "failed"), ADMIN, 1)],
    notices: [{ kind: "halted", at: "2026-11-30T12:00:00.000Z" }],
  });
  assert.deepEqual(staged.statements, []);
  assert.deepEqual(staged.failuresNotified, []);
});
