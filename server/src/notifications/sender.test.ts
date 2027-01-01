import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
import type { AddonRecord } from "../types.js";
import type { AccessDeps } from "./access.js";
import {
  EXPIRE_MS,
  HOURLY_CAP,
  NotificationSender,
  RETRY_MS,
  type NotificationSenderDeps,
  type NotificationTransport,
  type OutgoingMessage,
  type TransportResult,
} from "./sender.js";
import { NotificationStore, type DestinationRow } from "./store.js";
import { defaultPrefs, type NotificationKind, type NotificationPrefs, type NotificationRecipient } from "./types.js";

const OWNER = "usr_owner";
const ADMIN = "usr_admin";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const DESTINATION = "dest-1";

interface Call {
  destination: DestinationRow;
  message: OutgoingMessage;
}

interface Fixture {
  database: AppDatabase;
  store: NotificationStore;
  sender: NotificationSender;
  calls: Call[];
  addons: AddonRecord[];
  setNow(value: number): void;
  setRestricted(value: boolean): void;
}

async function fixture(
  t: TestContext,
  options: {
    owner?: string;
    users?: NotificationRecipient[];
    prefs?: NotificationPrefs[];
    transport?: () => Promise<TransportResult>;
    noTransport?: boolean;
    wake?: boolean;
  } = {},
): Promise<Fixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "notification-sender-"));
  const database = await openAppDatabase({ dataDir: dir });
  const owner = options.owner ?? OWNER;
  const users = options.users ?? [{ id: owner, role: owner === ADMIN ? "admin" : "user" }];
  let now = NOW;
  let restricted = false;
  let sequence = 0;
  t.after(async () => {
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });

  await database.run(
    "INSERT INTO notification_destinations (id, owner, kind, detail, disabled_reason, created_at) VALUES (?, ?, 'ntfy', 'titles', NULL, ?)",
    [DESTINATION, owner, new Date(NOW).toISOString()],
  );
  for (const prefs of options.prefs ?? []) {
    await database.run(
      "INSERT INTO notification_prefs (owner, data, updated_at) VALUES (?, ?, ?)",
      [owner, JSON.stringify(prefs), new Date(NOW).toISOString()],
    );
  }

  const store = new NotificationStore({
    database,
    users: () => users,
    now: () => now,
    timeZone: () => "UTC",
    newId: () => `store-${++sequence}`,
  });
  await store.load();
  const addons: AddonRecord[] = [];
  const access: AccessDeps = {
    users: () => users,
    prefsFor: (id) => store.prefsFor(id),
    addons: () => addons,
    libraries: () => [],
  };
  const calls: Call[] = [];
  const transport: NotificationTransport = {
    wake: options.wake,
    async send(destination, message) {
      calls.push({ destination, message });
      return options.transport ? await options.transport() : { ok: true };
    },
  };
  const deps: NotificationSenderDeps = {
    database,
    store,
    access,
    language: () => "en",
    transports: options.noTransport ? {} : { ntfy: transport },
    now: () => now,
    timeZone: () => "UTC",
    restricted: () => restricted,
    newId: () => `attempt-${++sequence}`,
  };
  return {
    database,
    store,
    sender: new NotificationSender(deps),
    calls,
    addons,
    setNow(value) {
      now = value;
    },
    setRestricted(value) {
      restricted = value;
    },
  };
}

async function stage(
  fixtureValue: Fixture,
  kind: NotificationKind,
  dedupeKey: string,
  subject: Record<string, unknown>,
  owner = OWNER,
): Promise<void> {
  const statements = fixtureValue.store.stage([{ kind, recipient: owner, dedupeKey, subject }]);
  if (statements.length) await fixtureValue.database.batch(statements);
}

async function runWhenDue(fixtureValue: Fixture): Promise<void> {
  const row = await fixtureValue.database.get<{ due_at: string }>(
    "SELECT due_at FROM notification_deliveries WHERE state = 'waiting' ORDER BY due_at LIMIT 1",
  );
  assert.ok(row);
  fixtureValue.setNow(Date.parse(row.due_at));
  await fixtureValue.sender.runOnce();
}

test("a due delivery is sent once and a future delivery is untouched", async (t) => {
  const value = await fixture(t);
  await stage(value, "episode.released", "released:1", { name: "Example", season: 1, episode: 2 });
  value.setNow(NOW - 1);
  await value.sender.runOnce();
  assert.equal(value.calls.length, 0);
  assert.equal((await value.database.get<{ state: string }>(
    "SELECT state FROM notification_deliveries",
  ))?.state, "waiting");

  await runWhenDue(value);
  const row = await value.database.get<{ state: string; dispatched_at: string | null; attempts: number }>(
    "SELECT state, dispatched_at, attempts FROM notification_deliveries",
  );
  assert.deepEqual(row, {
    state: "sent",
    dispatched_at: new Date(NOW).toISOString(),
    attempts: 1,
  });
  assert.equal(value.calls.length, 1);
  assert.equal(value.calls[0]!.message.body, "Example S01E02 is out");
  await value.sender.runOnce();
  assert.equal(value.calls.length, 1);
});

test("the first message goes out at once and the rest of a season follows as one", async (t) => {
  const value = await fixture(t);
  for (let episode = 1; episode <= 5; episode += 1) {
    value.setNow(NOW + (episode - 1) * 20_000);
    await stage(value, "episode.released", `released:${episode}`, { name: "Example", season: 1, episode });
    await value.sender.runOnce();
  }
  assert.deepEqual(value.calls.map((call) => call.message.body), ["Example S01E01 is out"]);

  value.setNow(NOW + 2 * 60_000 - 1);
  await value.sender.runOnce();
  assert.equal(value.calls.length, 1);
  value.setNow(NOW + 2 * 60_000);
  await value.sender.runOnce();
  assert.equal(value.calls.length, 2);
  for (const episode of [2, 3, 4, 5]) assert.match(value.calls[1]!.message.body, new RegExp(`S01E0${episode}`));
  assert.doesNotMatch(value.calls[1]!.message.body, /S01E01/);
});

for (const [name, addonKey] of [["sent", undefined], ["dropped", "removed-addon"]] as const) {
  test(`an event that joins a batch just before it is ${name} is not lost`, async (t) => {
    const value = await fixture(t);
    await stage(value, "episode.released", "released:1", { name: "First Show", ...(addonKey ? { addonKey } : {}) });

    const { database } = value;
    const all = database.all.bind(database);
    let joined = false;
    database.all = (async (...args: Parameters<AppDatabase["all"]>) => {
      const rows = await all(...args);
      if (!joined && args[0].includes("notification_delivery_events")) {
        joined = true;
        await stage(value, "episode.released", "released:2", { name: "Second Show" });
      }
      return rows;
    }) as AppDatabase["all"];

    await value.sender.runOnce();
    assert.equal(joined, true);
    assert.equal(value.calls.length, 0);
    await value.sender.runOnce();
    assert.equal(value.calls.length, 1);
    assert.match(value.calls[0]!.message.body, /Second Show/);
    assert.equal(value.calls[0]!.message.body.includes("First Show"), addonKey === undefined);
  });
}

test("events that are no longer accessible are omitted, and an empty delivery is dropped", async (t) => {
  const value = await fixture(t);
  await stage(value, "episode.released", "released:allowed", { name: "Visible Show" });
  await stage(value, "episode.released", "released:blocked", { name: "Blocked Show", addonKey: "removed-addon" });
  await runWhenDue(value);
  assert.equal(value.calls.length, 1);
  assert.ok(value.calls[0]!.message.body.includes("Visible Show"));
  assert.ok(!value.calls[0]!.message.body.includes("Blocked Show"));

  const blocked = await fixture(t);
  await stage(blocked, "episode.released", "released:one", { name: "First", addonKey: "removed-addon" });
  await stage(blocked, "episode.released", "released:two", { name: "Second", addonKey: "removed-addon" });
  await runWhenDue(blocked);
  assert.equal(blocked.calls.length, 0);
  assert.equal((await blocked.database.get<{ state: string }>(
    "SELECT state FROM notification_deliveries",
  ))?.state, "dropped");
});

test("quiet hours hold ordinary kinds while queue halted is urgent", async (t) => {
  const prefs = defaultPrefs(true);
  prefs.quiet = { from: "12:05", to: "13:00" };
  const value = await fixture(t, { owner: ADMIN, prefs: [prefs] });
  await stage(value, "episode.released", "released:quiet", { name: "Quiet Show" }, ADMIN);
  await stage(value, "queue.halted", "halted:1", {}, ADMIN);
  value.setNow(Date.parse("2026-11-30T12:05:00.000Z"));
  await value.sender.runOnce();

  assert.equal(value.calls.length, 1);
  assert.equal(value.calls[0]!.message.kind, "queue.halted");
  assert.deepEqual(await value.database.get<{ due_at: string; state: string }>(
    "SELECT due_at, state FROM notification_deliveries WHERE kind = 'episode.released'",
  ), { due_at: "2026-11-30T13:00:00.000Z", state: "waiting" });
});

test("the hourly cap delays the next message until the first leaves the window", async (t) => {
  const value = await fixture(t);
  const dispatchedAt = new Date(NOW - 50 * 60_000).toISOString();
  for (let index = 0; index < HOURLY_CAP; index += 1) {
    await stage(value, "episode.released", `sent:${index}`, { name: `Show ${index}` });
    await value.database.run(
      "UPDATE notification_deliveries SET state = 'sent', dispatched_at = ? WHERE state = 'waiting'",
      [dispatchedAt],
    );
  }
  await stage(value, "episode.released", "cap:next", { name: "Next Show" });
  await runWhenDue(value);
  assert.equal(value.calls.length, 0);
  assert.equal((await value.database.get<{ due_at: string; state: string }>(
    "SELECT due_at, state FROM notification_deliveries WHERE state = 'waiting'",
  ))?.due_at, new Date(NOW + 10 * 60_000).toISOString());
});

test("retryable failures use the ladder and succeed on the fourth attempt", async (t) => {
  const outcomes: TransportResult[] = [
    { ok: false, retry: true, reason: "temporary" },
    { ok: false, retry: true, reason: "temporary" },
    { ok: false, retry: true, reason: "temporary" },
    { ok: true },
  ];
  const value = await fixture(t, { transport: async () => outcomes.shift()! });
  await stage(value, "episode.released", "released:retry", { name: "Retry Show" });
  await runWhenDue(value);
  for (let attempt = 1; attempt < 4; attempt += 1) {
    const row = await value.database.get<{ attempts: number; due_at: string; state: string }>(
      "SELECT attempts, due_at, state FROM notification_deliveries",
    );
    assert.equal(row?.attempts, attempt);
    assert.equal(row?.state, "waiting");
    value.setNow(Date.parse(row!.due_at));
    await value.sender.runOnce();
  }
  assert.equal(value.calls.length, 4);
  assert.equal((await value.database.get<{ state: string; attempts: number }>(
    "SELECT state, attempts FROM notification_deliveries",
  ))?.state, "sent");
});

test("four failures drop the delivery", async (t) => {
  const value = await fixture(t, {
    transport: async () => ({ ok: false, retry: true, reason: "still failing" }),
  });
  await stage(value, "episode.released", "released:drop", { name: "Drop Show" });
  await runWhenDue(value);
  for (let attempt = 1; attempt < 4; attempt += 1) {
    const row = await value.database.get<{ due_at: string }>("SELECT due_at FROM notification_deliveries");
    value.setNow(Date.parse(row!.due_at));
    await value.sender.runOnce();
  }
  assert.equal(value.calls.length, 4);
  assert.deepEqual(await value.database.get<{ state: string; attempts: number }>(
    "SELECT state, attempts FROM notification_deliveries",
  ), { state: "dropped", attempts: 4 });
});

test("retryAfterMs wins when it is later than the ladder delay", async (t) => {
  const value = await fixture(t, {
    transport: async () => ({ ok: false, retry: true, retryAfterMs: 10 * 60_000, reason: "slow down" }),
  });
  await stage(value, "episode.released", "released:after", { name: "Later" });
  await runWhenDue(value);
  assert.equal((await value.database.get<{ due_at: string }>(
    "SELECT due_at FROM notification_deliveries",
  ))?.due_at, new Date(NOW + 10 * 60_000).toISOString());
});

test("a gone answer disables a destination and drops its other waiting deliveries", async (t) => {
  const value = await fixture(t, {
    transport: async () => ({ ok: false, retry: false, gone: "disable", reason: "revoked" }),
  });
  await stage(value, "episode.released", "released:gone", { name: "Gone Show" });
  await stage(value, "download.failed", "failed:gone", { title: "Gone Download" });
  await runWhenDue(value);
  assert.equal(value.calls.length, 1);
  assert.equal((await value.database.get<{ disabled_reason: string }>(
    "SELECT disabled_reason FROM notification_destinations",
  ))?.disabled_reason, "revoked");
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM notification_deliveries WHERE state = 'waiting'",
  ))?.count, 0);
});

test("a gone answer can delete the destination", async (t) => {
  const value = await fixture(t, {
    transport: async () => ({ ok: false, retry: false, gone: "delete", reason: "gone" }),
  });
  await stage(value, "episode.released", "released:delete", { name: "Delete Show" });
  await runWhenDue(value);
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM notification_destinations",
  ))?.count, 0);
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM notification_deliveries",
  ))?.count, 0);
});

test("an event staged after the first attempt starts a new delivery", async (t) => {
  const value = await fixture(t, {
    transport: async () => ({ ok: false, retry: true, reason: "retry" }),
  });
  await stage(value, "episode.released", "released:first", { name: "First" });
  await runWhenDue(value);
  await stage(value, "episode.released", "released:second", { name: "Second" });
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM notification_deliveries",
  ))?.count, 2);
});

test("unfinished deliveries expire after 24 hours", async (t) => {
  const value = await fixture(t);
  await stage(value, "episode.released", "released:expire", { name: "Old" });
  value.setNow(NOW + EXPIRE_MS + 1);
  await value.sender.runOnce();
  assert.equal(value.calls.length, 0);
  assert.equal((await value.database.get<{ state: string }>(
    "SELECT state FROM notification_deliveries",
  ))?.state, "dropped");
});

test("restricted mode changes nothing", async (t) => {
  const value = await fixture(t);
  await stage(value, "episode.released", "released:restricted", { name: "Restricted" });
  value.setRestricted(true);
  await runWhenDue(value);
  assert.equal(value.calls.length, 0);
  assert.deepEqual(await value.database.get<{ state: string; attempts: number }>(
    "SELECT state, attempts FROM notification_deliveries",
  ), { state: "waiting", attempts: 0 });
});

test("a destination kind without a transport is left untouched", async (t) => {
  const value = await fixture(t, { noTransport: true });
  await stage(value, "episode.released", "released:no-transport", { name: "Waiting" });
  await runWhenDue(value);
  assert.equal((await value.database.get<{ state: string; attempts: number }>(
    "SELECT state, attempts FROM notification_deliveries",
  ))?.state, "waiting");
});

test("a thrown transport error counts as a retry", async (t) => {
  const value = await fixture(t, {
    transport: async () => { throw new Error("network down"); },
  });
  await stage(value, "episode.released", "released:throw", { name: "Throws" });
  await runWhenDue(value);
  assert.deepEqual(await value.database.get<{ state: string; attempts: number; due_at: string }>(
    "SELECT state, attempts, due_at FROM notification_deliveries",
  ), {
    state: "waiting",
    attempts: 1,
    due_at: new Date(NOW + RETRY_MS[0]!).toISOString(),
  });
});

test("concurrent runs send a delivery only once", async (t) => {
  const value = await fixture(t);
  await stage(value, "episode.released", "released:concurrent", { name: "Once" });
  const due = await value.database.get<{ due_at: string }>("SELECT due_at FROM notification_deliveries");
  value.setNow(Date.parse(due!.due_at));
  await Promise.all([value.sender.runOnce(), value.sender.runOnce()]);
  assert.equal(value.calls.length, 1);
});

test("a wake transport dispatches an empty message and awaits collection", async (t) => {
  const value = await fixture(t, { wake: true });
  await stage(value, "episode.released", "wake", { name: "Hidden until collection" });
  await runWhenDue(value);
  assert.equal(value.calls.length, 1);
  assert.equal(value.calls[0]!.message.title, "");
  assert.equal(value.calls[0]!.message.body, "");
  assert.deepEqual(await value.database.get<{ state: string; dispatched_at: string }>(
    "SELECT state, dispatched_at FROM notification_deliveries",
  ), {
    state: "awaiting_collection",
    dispatched_at: new Date(NOW).toISOString(),
  });
});

test("a temporary wake failure returns dispatching to waiting", async (t) => {
  const value = await fixture(t, {
    wake: true,
    transport: async () => ({ ok: false, retry: true, reason: "temporary" }),
  });
  await stage(value, "episode.released", "wake-retry", { name: "Retry wake" });
  await runWhenDue(value);
  assert.deepEqual(await value.database.get<{ state: string; attempts: number; due_at: string }>(
    "SELECT state, attempts, due_at FROM notification_deliveries",
  ), {
    state: "waiting",
    attempts: 1,
    due_at: new Date(NOW + RETRY_MS[0]!).toISOString(),
  });
});

test("a batch collected before provider acceptance is not reopened", async (t) => {
  let release!: (result: TransportResult) => void;
  let started!: () => void;
  const sending = new Promise<void>((resolve) => { started = resolve; });
  const result = new Promise<TransportResult>((resolve) => { release = resolve; });
  const value = await fixture(t, {
    wake: true,
    transport: async () => {
      started();
      return await result;
    },
  });
  await stage(value, "episode.released", "early", { name: "Early" });
  const due = await value.database.get<{ due_at: string; id: string }>(
    "SELECT due_at, id FROM notification_deliveries",
  );
  value.setNow(Date.parse(due!.due_at));
  const running = value.sender.runOnce();
  await sending;
  assert.equal((await value.database.get<{ state: string }>(
    "SELECT state FROM notification_deliveries",
  ))?.state, "dispatching");
  await value.database.run(
    "UPDATE notification_deliveries SET state = 'sent', dispatched_at = ? WHERE id = ?",
    [new Date(NOW).toISOString(), due!.id],
  );
  release({ ok: true });
  await running;
  assert.equal((await value.database.get<{ state: string }>(
    "SELECT state FROM notification_deliveries",
  ))?.state, "sent");
});

test("recover returns interrupted wake attempts to waiting and drops the exhausted", async (t) => {
  const value = await fixture(t, { wake: true });
  await stage(value, "episode.released", "recover", { name: "Recover" });
  await stage(value, "download.failed", "exhausted", { title: "Exhausted" });
  await value.database.run(
    "UPDATE notification_deliveries SET state = 'dispatching', attempts = 1, attempt_id = 'old' WHERE kind = 'episode.released'",
  );
  await value.database.run(
    "UPDATE notification_deliveries SET state = 'dispatching', attempts = ? WHERE kind = 'download.failed'",
    [1 + RETRY_MS.length],
  );
  await value.sender.recover();
  assert.deepEqual(await value.database.all<{ kind: string; state: string; due_at: string }>(
    "SELECT kind, state, due_at FROM notification_deliveries ORDER BY kind",
  ), [
    { kind: "download.failed", state: "dropped", due_at: new Date(NOW).toISOString() },
    { kind: "episode.released", state: "waiting", due_at: new Date(NOW).toISOString() },
  ]);
});

test("expiry includes batches awaiting collection", async (t) => {
  const value = await fixture(t, { wake: true });
  await stage(value, "episode.released", "awaiting-expire", { name: "Old wake" });
  await value.database.run(
    "UPDATE notification_deliveries SET state = 'awaiting_collection'",
  );
  value.setNow(NOW + EXPIRE_MS + 1);
  await value.sender.runOnce();
  assert.equal((await value.database.get<{ state: string }>(
    "SELECT state FROM notification_deliveries",
  ))?.state, "dropped");
});

test("stopping waits neither for a silent service nor for the rest of the pass", async (t) => {
  let answer: (result: TransportResult) => void = () => undefined;
  const value = await fixture(t, { owner: ADMIN, transport: () => new Promise((resolve) => { answer = resolve; }) });
  await stage(value, "episode.released", "released:stop", { name: "Waiting Show" }, ADMIN);
  await stage(value, "queue.halted", "halted:stop", {}, ADMIN);
  value.setNow(NOW + 10 * 60_000);
  const pass = value.sender.runOnce();
  while (!value.calls.length) await new Promise((resolve) => setImmediate(resolve));

  const stopped = await Promise.race([
    value.sender.stop(20).then(() => "stopped"),
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500)),
  ]);
  assert.equal(stopped, "stopped");
  answer({ ok: true });
  await pass;
  assert.equal(value.calls.length, 1, "the other message is left for the next start");
  assert.equal((await value.database.all("SELECT id FROM notification_deliveries WHERE state = 'waiting'")).length, 1);
});
