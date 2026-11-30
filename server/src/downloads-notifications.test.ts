import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  DownloadQueue,
  type DownloadJob,
  type QueueJobTransition,
  type QueueNotice,
  type QueueNotificationHook,
} from "./downloads.js";
import { createQueueNotifier } from "./notifications/queue-events.js";
import { NotificationStore } from "./notifications/store.js";
import { defaultPrefs } from "./notifications/types.js";
import { openAppDatabase, type AppDatabase, type Statement } from "./storage/app-database.js";

const USER = "usr_notifications";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");

type QueueInternals = {
  jobs: DownloadJob[];
  pendingNotices: QueueNotice[];
  save(): Promise<void>;
  write(): Promise<void>;
};

interface RecordedStage {
  transitions: QueueJobTransition[];
  notices: QueueNotice[];
  committed: number;
}

const recordingHook = () => {
  const calls: RecordedStage[] = [];
  const hook: QueueNotificationHook = {
    stage(input) {
      const recorded = {
        transitions: input.transitions.map((transition) => ({
          ...transition,
          job: { ...transition.job },
        })),
        notices: [...input.notices],
        committed: 0,
      };
      calls.push(recorded);
      const statements: Statement[] = [
        ...input.transitions.map((transition) => ({
          sql: "INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)",
          params: [`fake.transition.${calls.length}.${transition.job.id}`, JSON.stringify({
            status: transition.status,
            failureSeq: transition.failureSeq,
          })],
        })),
        ...input.notices.map((_, index) => ({
          sql: "INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)",
          params: [`fake.notice.${calls.length}.${index}`, "notice"],
        })),
      ];
      return {
        statements,
        failuresNotified: input.transitions
          .filter((transition) => transition.status === "failed")
          .map((transition) => transition.job.id),
        committed() {
          recorded.committed += 1;
        },
      };
    },
  };
  return { hook, calls };
};

const queuedJob = (id: string): DownloadJob => ({
  id,
  title: `Job ${id}`,
  ownerUserId: USER,
  status: "paused",
  pauseReason: "user",
  target: `${id}.mkv`,
  received: 1,
  speed: 0,
  createdAt: "2026-11-30T10:00:00.000Z",
  updatedAt: "2026-11-30T11:00:00.000Z",
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "downloads-notifications-"));
  const dataDir = path.join(dir, "data");
  const downloads = path.join(dir, "downloads");
  const database = await openAppDatabase({ dataDir });
  const queues: DownloadQueue[] = [];
  const batches: Statement[][] = [];
  let failNextBatch: (() => void) | undefined;

  const observed = new Proxy(database, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          batches.push(statements);
          const fail = failNextBatch;
          failNextBatch = undefined;
          if (fail) {
            fail();
            throw new Error("database write failed");
          }
          return await target.batch(statements);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  t.after(async () => {
    for (const queue of queues.reverse()) await queue.stop();
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });

  const open = async (hook?: QueueNotificationHook, useDatabase = true) => {
    const queue = new DownloadQueue(() => 1, () => 1, dataDir, downloads, {
      notifications: hook,
    });
    if (useDatabase) queue.attachDatabase(observed);
    queues.push(queue);
    await queue.load();
    return {
      queue,
      internal: queue as unknown as QueueInternals,
    };
  };

  return {
    database,
    batches,
    open,
    failNextBatch(action?: () => void) {
      failNextBatch = action ?? (() => undefined);
    },
  };
}

async function storedJob(database: AppDatabase, id: string): Promise<DownloadJob | undefined> {
  const row = await database.get<{ data: string }>("SELECT data FROM download_jobs WHERE id = ?", [id]);
  return row ? JSON.parse(row.data) as DownloadJob : undefined;
}

async function addPaused(internal: QueueInternals, id: string): Promise<DownloadJob> {
  const job = queuedJob(id);
  internal.jobs.push(job);
  await internal.save();
  return job;
}

const transitionCalls = (calls: RecordedStage[]) =>
  calls.filter((call) => call.transitions.length);

test("one failed transition is staged once, then neither a resave nor a restart repeats it", async (t) => {
  const app = await fixture(t);
  const firstHook = recordingHook();
  const first = await app.open(firstHook.hook);
  const job = await addPaused(first.internal, "failed-job");
  firstHook.calls.length = 0;

  job.status = "failed";
  job.errorKey = "err.disk";
  await first.internal.save();
  assert.deepEqual(transitionCalls(firstHook.calls).map((call) => ({
    id: call.transitions[0]!.job.id,
    status: call.transitions[0]!.status,
    failureSeq: call.transitions[0]!.failureSeq,
  })), [{ id: "failed-job", status: "failed", failureSeq: 1 }]);
  assert.equal(transitionCalls(firstHook.calls)[0]!.committed, 1);

  await first.internal.save();
  assert.equal(transitionCalls(firstHook.calls).length, 1);

  const restartedHook = recordingHook();
  await app.open(restartedHook.hook);
  assert.equal(transitionCalls(restartedHook.calls).length, 0);
  assert.deepEqual(await storedJob(app.database, "failed-job"), {
    ...job,
    notifiedFailureKey: "err.disk",
    notifiedFailureSeq: 1,
  });
});

test("manual failure keys advance sequence only when the key changes", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const { internal } = await app.open(recording.hook);
  const job = await addPaused(internal, "retry-job");
  recording.calls.length = 0;

  const fail = async (key: string) => {
    job.status = "failed";
    job.errorKey = key;
    await internal.save();
  };
  const retry = async () => {
    job.status = "paused";
    job.pauseReason = "user";
    delete job.errorKey;
    await internal.save();
  };

  await fail("A");
  await retry();
  await fail("A");
  await retry();
  await fail("B");
  await retry();
  await fail("A");

  assert.deepEqual(transitionCalls(recording.calls).map((call) => ({
    key: call.transitions[0]!.job.errorKey,
    seq: call.transitions[0]!.failureSeq,
  })), [
    { key: "A", seq: 1 },
    { key: "B", seq: 2 },
    { key: "A", seq: 3 },
  ]);
  assert.deepEqual(await storedJob(app.database, "retry-job"), {
    ...job,
    notifiedFailureKey: "A",
    notifiedFailureSeq: 3,
  });
});

test("a failed batch writes neither side and the next write stages the transition again", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const { internal } = await app.open(recording.hook);
  const job = await addPaused(internal, "batch-job");
  recording.calls.length = 0;

  job.status = "failed";
  job.errorKey = "err.disk";
  app.failNextBatch();
  await assert.rejects(internal.write(), /database write failed/);
  assert.equal(job.notifiedFailureKey, undefined);
  assert.equal(job.notifiedFailureSeq, undefined);
  assert.equal((await storedJob(app.database, "batch-job"))?.status, "paused");
  assert.deepEqual(await app.database.all("SELECT key FROM meta WHERE key LIKE 'fake.%'"), []);

  await internal.write();
  assert.deepEqual(transitionCalls(recording.calls).map((call) => call.transitions[0]!.failureSeq), [1, 1]);
  assert.deepEqual(await storedJob(app.database, "batch-job"), {
    ...job,
    notifiedFailureKey: "err.disk",
    notifiedFailureSeq: 1,
  });
  assert.equal((await app.database.all("SELECT key FROM meta WHERE key LIKE 'fake.%'")).length, 1);

  const final = app.batches.at(-1)!;
  assert.ok(final.some((statement) => statement.sql.startsWith("INSERT INTO download_jobs")));
  assert.ok(final.some((statement) =>
    statement.params?.some((param) => typeof param === "string" && param.includes("fake.transition."))));
});

test("a notice pushed while a failed batch was in flight is staged by the retry", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const { internal } = await app.open(recording.hook);
  const job = await addPaused(internal, "notice-job");
  recording.calls.length = 0;

  job.target = "notice-job-renamed.mkv";
  app.failNextBatch(() => {
    internal.pendingNotices.push({ kind: "halted", at: "2026-11-30T12:00:00.000Z" });
  });
  await assert.rejects(internal.write(), /database write failed/);
  assert.deepEqual(recording.calls[0]!.notices, []);
  assert.deepEqual(internal.pendingNotices, [{ kind: "halted", at: "2026-11-30T12:00:00.000Z" }]);

  await internal.write();
  assert.deepEqual(recording.calls[1]!.notices, [{ kind: "halted", at: "2026-11-30T12:00:00.000Z" }]);
  assert.deepEqual(internal.pendingNotices, []);
});

test("the JSON backend never calls the notification hook", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const { internal } = await app.open(recording.hook, false);
  await addPaused(internal, "json-job");
  assert.equal(recording.calls.length, 0);
});

test("the real notifier commits a queue failure into its outbox batch", async (t) => {
  const app = await fixture(t);
  await app.database.run(
    "INSERT INTO notification_destinations (id, owner, kind, detail, disabled_reason, created_at) VALUES ('dest', ?, 'ntfy', 'titles', NULL, ?)",
    [USER, new Date(NOW).toISOString()],
  );
  const store = new NotificationStore({
    database: app.database,
    users: () => [{ id: USER, role: "user" }],
    now: () => NOW,
    timeZone: () => "UTC",
  });
  await store.load();
  const hook = createQueueNotifier({
    store,
    users: () => [{ id: USER, role: "user" }],
    followAddonKey: () => undefined,
  });
  const { internal } = await app.open(hook);
  const job = await addPaused(internal, "real-notifier");

  job.status = "failed";
  job.errorKey = "err.disk";
  await internal.save();

  const events = await app.database.all<{ owner: string; kind: string; dedupe_key: string }>(
    "SELECT owner, kind, dedupe_key FROM notification_events",
  );
  assert.deepEqual(events, [{ owner: USER, kind: "download.failed", dedupe_key: "failed:real-notifier:1" }]);
  assert.equal((await storedJob(app.database, "real-notifier"))?.notifiedFailureSeq, 1);
  assert.equal(defaultPrefs(false).events["download.failed"], true);
});
