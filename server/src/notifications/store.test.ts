import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { openAppDatabase, type AppDatabase } from "../storage/app-database.js";
import { FOLD_MS, NotificationStore, type NotificationStoreDeps } from "./store.js";
import { defaultPrefs, type NotificationRecipient } from "./types.js";

const ADMIN = "usr_00000001";
const USER = "usr_00000002";
const OTHER = "usr_00000003";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");

interface Counts { run: number; batch: number }

const counted = (database: AppDatabase): { database: AppDatabase; counts: Counts } => {
  const counts: Counts = { run: 0, batch: 0 };
  const proxy = new Proxy(database, {
    get(target, property) {
      if (property === "run") {
        return (...args: Parameters<AppDatabase["run"]>) => {
          counts.run += 1;
          return target.run(...args);
        };
      }
      if (property === "batch") {
        return (...args: Parameters<AppDatabase["batch"]>) => {
          counts.batch += 1;
          return target.batch(...args);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { database: proxy, counts };
};

interface Fixture {
  database: AppDatabase;
  store: NotificationStore;
  users: NotificationRecipient[];
  counts: Counts;
  setNow: (value: number) => void;
}

async function fixture(
  t: TestContext,
  options: {
    users?: NotificationRecipient[];
    destinations?: Array<{
      id: string;
      owner: string;
      kind?: string;
      detail?: "titles" | "plain";
      topic?: string;
      disabledReason?: string | null;
    }>;
    prefs?: Array<{ owner: string; data: unknown }>;
    available?: boolean;
    now?: number;
  } = {},
): Promise<Fixture> {
  const dir = mkdtempSync(path.join(tmpdir(), "notification-store-"));
  const raw = options.available === false ? undefined : await openAppDatabase({ dataDir: dir });
  t.after(async () => {
    if (raw) await raw.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const users = options.users ?? [{ id: USER, role: "user" }];
  if (raw) {
    for (const destination of options.destinations ?? []) {
      await raw.run(
        "INSERT INTO notification_destinations (id, owner, kind, detail, topic, disabled_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          destination.id,
          destination.owner,
          destination.kind ?? "ntfy",
          destination.detail ?? "titles",
          destination.topic ?? null,
          destination.disabledReason ?? null,
          new Date(NOW).toISOString(),
        ],
      );
    }
    for (const prefs of options.prefs ?? []) {
      await raw.run(
        "INSERT INTO notification_prefs (owner, data, updated_at) VALUES (?, ?, ?)",
        [prefs.owner, JSON.stringify(prefs.data), new Date(NOW).toISOString()],
      );
    }
  }
  const wrapped = raw ? counted(raw) : { database: undefined, counts: { run: 0, batch: 0 } };
  let now = options.now ?? NOW;
  const deps: NotificationStoreDeps = {
    database: wrapped.database,
    users: () => users,
    now: () => now,
    timeZone: () => "UTC",
    newId: (() => {
      let id = 0;
      return () => `generated-${++id}`;
    })(),
  };
  const store = new NotificationStore(deps);
  await store.load();
  wrapped.counts.run = 0;
  wrapped.counts.batch = 0;
  return {
    database: raw!,
    store,
    users,
    counts: wrapped.counts,
    setNow(value) {
      now = value;
    },
  };
}

const event = (recipient: string, dedupeKey: string, kind: Parameters<NotificationStore["stage"]>[0][number]["kind"] = "episode.released") => ({
  kind,
  recipient,
  dedupeKey,
  subject: { title: "An event" },
});

test("loads defaults and clamps administrator preferences after demotion", async (t) => {
  const users: NotificationRecipient[] = [
    { id: ADMIN, role: "admin" },
    { id: USER, role: "user" },
  ];
  const data = defaultPrefs(true);
  data.events["download.completed"] = true;
  data.allAccounts = true;
  data.quiet = { from: "22:00", to: "07:00" };
  const { store } = await fixture(t, { users, prefs: [{ owner: ADMIN, data }] });

  assert.deepEqual(store.prefsFor(ADMIN), data);
  assert.deepEqual(store.prefsFor(USER), defaultPrefs(false));

  users[0] = { id: ADMIN, role: "user" };
  const demoted = store.prefsFor(ADMIN);
  assert.equal(demoted.events["queue.halted"], false);
  assert.equal(demoted.events["queue.resumed"], false);
  assert.equal(demoted.events["download.completed"], true);
  assert.equal(demoted.allAccounts, false);
  assert.deepEqual(demoted.quiet, { from: "22:00", to: "07:00" });
});

test("administrator security preferences are always on whatever is stored", async (t) => {
  const users: NotificationRecipient[] = [{ id: ADMIN, role: "admin" }];
  const data = defaultPrefs(true);
  for (const kind of [
    "security.admins",
    "security.twoFactorWeakened",
    "security.adminSignIn",
    "security.passwordEnvReset",
  ] as const) {
    data.events[kind] = false;
  }
  const { store } = await fixture(t, { users, prefs: [{ owner: ADMIN, data }] });
  const prefs = store.prefsFor(ADMIN);
  for (const kind of [
    "security.admins",
    "security.twoFactorWeakened",
    "security.adminSignIn",
    "security.passwordEnvReset",
  ] as const) {
    assert.equal(prefs.events[kind], true, kind);
  }
});

test("saving default-on preferences creates releaseSince and later unchanged saves write nothing", async (t) => {
  const { store, counts } = await fixture(t, { users: [{ id: ADMIN, role: "admin" }] });
  const unchanged = defaultPrefs(true);
  assert.deepEqual(await store.savePrefs(ADMIN, unchanged), unchanged);
  assert.equal(counts.run, 1);
  assert.ok(store.releaseSince(ADMIN));

  const changed = defaultPrefs(true);
  changed.events["download.completed"] = true;
  assert.deepEqual(await store.savePrefs(ADMIN, changed), changed);
  assert.equal(counts.run, 2);
  assert.deepEqual(store.prefsFor(ADMIN), changed);
  await store.savePrefs(ADMIN, changed);
  assert.equal(counts.run, 2);
});

test("ntfy channel configuration round-trips and unchanged saves write nothing", async (t) => {
  const { database, store, counts } = await fixture(t, { users: [{ id: ADMIN, role: "admin" }] });
  assert.deepEqual(store.ntfyChannel(), { enabled: false, server: "", allowLan: false, token: "" });
  assert.deepEqual(store.channelsView(), { ntfy: false, push: true });

  const saved = await store.saveNtfyChannel({
    enabled: true,
    server: "https://ntfy.example",
    allowLan: true,
    token: "secret-token",
  });
  assert.deepEqual(saved, {
    enabled: true,
    server: "https://ntfy.example",
    allowLan: true,
    tokenSet: true,
  });
  assert.deepEqual(store.channelsView(), { ntfy: true, push: true });
  assert.equal(counts.run, 1);
  assert.deepEqual(await database.get("SELECT kind FROM notification_channels"), { kind: "ntfy" });

  await store.saveNtfyChannel({ enabled: true, server: "https://ntfy.example" });
  assert.equal(counts.run, 1);

  const reloaded = new NotificationStore({
    database,
    users: () => [{ id: ADMIN, role: "admin" }],
    now: () => NOW,
    timeZone: () => "UTC",
  });
  await reloaded.load();
  assert.deepEqual(reloaded.ntfyChannel(), {
    enabled: true,
    server: "https://ntfy.example",
    allowLan: true,
    token: "secret-token",
  });
});

test("the push channel defaults on and unchanged saves write nothing", async (t) => {
  const { database, store, counts } = await fixture(t, { users: [{ id: ADMIN, role: "admin" }] });
  assert.deepEqual(store.pushChannel(), { enabled: true });
  assert.deepEqual(await store.savePushChannel(true), { enabled: true });
  assert.equal(counts.run, 0);
  assert.deepEqual(await store.savePushChannel(false), { enabled: false });
  assert.equal(counts.run, 1);
  assert.deepEqual(await database.get("SELECT kind, data FROM notification_channels"), {
    kind: "push",
    data: JSON.stringify({ enabled: false }),
  });
  const reloaded = new NotificationStore({
    database,
    users: () => [{ id: ADMIN, role: "admin" }],
    now: () => NOW,
    timeZone: () => "UTC",
  });
  await reloaded.load();
  assert.deepEqual(reloaded.pushChannel(), { enabled: false });
});

test("push subscriptions update in place and expose only a stable endpoint id", async (t) => {
  const { database, store, counts } = await fixture(t);
  const endpoint = "https://fcm.googleapis.com/send/fixed-endpoint";
  const first = await store.savePushSubscription(USER, {
    endpoint,
    p256dh: "first-key",
    auth: "first-auth",
    origin: "https://example.test",
  });
  assert.equal(first.kind, "push");
  assert.equal(first.detail, "titles");
  assert.equal(first.endpointId, "5218e6319250807519e88d0d038257ef");
  assert.equal(JSON.stringify(first).includes(endpoint), false);
  assert.equal(JSON.stringify(first).includes("first-key"), false);
  assert.equal(counts.batch, 1);

  const updated = await store.savePushSubscription(USER, {
    endpoint,
    p256dh: "second-key",
    auth: "second-auth",
    origin: "https://example.test",
    detail: "plain",
  });
  assert.equal(updated.id, first.id);
  assert.equal(updated.detail, "plain");
  const row = await database.get<{ data: string }>("SELECT data FROM notification_destinations WHERE id = ?", [first.id]);
  assert.deepEqual(JSON.parse(row!.data), {
    p256dh: "second-key",
    auth: "second-auth",
    origin: "https://example.test",
  });
  assert.equal((await store.pushDestinationByEndpoint(endpoint))?.owner, USER);
});

test("moving an endpoint to another owner drops that subscription's unfinished batch", async (t) => {
  const { database, store } = await fixture(t, {
    users: [{ id: USER, role: "user" }, { id: OTHER, role: "user" }],
  });
  const endpoint = "https://fcm.googleapis.com/send/move-1";
  await store.savePushSubscription(USER, {
    endpoint,
    p256dh: "p",
    auth: "a",
    origin: "https://example.test",
  });
  await database.batch(store.stage([event(USER, "move")]));
  assert.equal((await database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM notification_deliveries",
  ))?.count, 1);

  await store.savePushSubscription(OTHER, {
    endpoint,
    p256dh: "p2",
    auth: "a2",
    origin: "https://example.test",
  });
  assert.deepEqual(await database.all("SELECT owner FROM notification_destinations"), [{ owner: OTHER }]);
  assert.equal((await database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM notification_deliveries",
  ))?.count, 0);
  assert.deepEqual(store.destinationsFor(USER), []);
  assert.equal(store.destinationsFor(OTHER)[0]?.kind, "push");
});

test("a replacement endpoint keeps the previous detail and deletes the old row", async (t) => {
  const { database, store } = await fixture(t);
  const previousEndpoint = "https://fcm.googleapis.com/send/old";
  const endpoint = "https://fcm.googleapis.com/send/new";
  const old = await store.savePushSubscription(USER, {
    endpoint: previousEndpoint,
    p256dh: "old-p",
    auth: "old-a",
    origin: "https://example.test",
    detail: "plain",
  });
  const replacement = await store.savePushSubscription(USER, {
    endpoint,
    p256dh: "new-p",
    auth: "new-a",
    origin: "https://example.test",
    previousEndpoint,
  });
  assert.notEqual(replacement.id, old.id);
  assert.equal(replacement.detail, "plain");
  assert.deepEqual(await database.all("SELECT endpoint FROM notification_destinations"), [{ endpoint }]);
  assert.deepEqual(store.destinationsFor(USER).map((destination) => destination.id), [replacement.id]);
});

test("a new ntfy destination chooses detail by child presence and starts releases", async (t) => {
  for (const [users, detail] of [
    [[{ id: USER, role: "user" }], "titles"],
    [[{ id: USER, role: "user" }, { id: OTHER, role: "user", child: true }], "plain"],
  ] as const) {
    await t.test(detail, async (subtest) => {
      const { store, counts } = await fixture(subtest, { users: [...users] });
      const destination = await store.createOrRegenerateNtfy(USER);
      assert.equal(destination.detail, detail);
      assert.equal(destination.topic?.length, 26);
      assert.match(destination.topic!, /^[a-z2-7]+$/);
      assert.equal(counts.run, 2, "the insert and markReleaseWanted");
      assert.ok(store.releaseSince(USER));
      assert.deepEqual(store.destinationsFor(USER), [destination]);
    });
  }
});

test("only the owner's first active destination starts releases", async (t) => {
  const { store, counts } = await fixture(t, {
    destinations: [{ id: "push-1", owner: USER, kind: "push" }],
  });
  const destination = await store.createOrRegenerateNtfy(USER);
  assert.equal(destination.kind, "ntfy");
  assert.equal(counts.run, 1);
  assert.equal(store.releaseSince(USER), undefined);
});

test("regenerating an ntfy topic clears disablement and drops waiting deliveries", async (t) => {
  const oldTopic = "abcdefghijklmnopqrstuvwxyz";
  const { database, store, counts } = await fixture(t, {
    destinations: [{
      id: "dest-1",
      owner: USER,
      detail: "plain",
      topic: oldTopic,
      disabledReason: "unauthorized",
    }],
  });
  const old = new Date(NOW).toISOString();
  await database.run(
    "INSERT INTO notification_deliveries (id, destination, kind, created_at, due_at, attempts, state, updated_at) VALUES ('waiting', 'dest-1', 'episode.released', ?, ?, 0, 'waiting', ?)",
    [old, old, old],
  );
  await database.run(
    "INSERT INTO notification_deliveries (id, destination, kind, created_at, due_at, attempts, state, updated_at) VALUES ('dispatching', 'dest-1', 'episode.released', ?, ?, 1, 'dispatching', ?)",
    [old, old, old],
  );
  counts.run = 0;
  counts.batch = 0;

  const destination = await store.createOrRegenerateNtfy(USER);
  assert.notEqual(destination.topic, oldTopic);
  assert.equal(destination.topic?.length, 26);
  assert.equal(destination.detail, "plain");
  assert.equal(destination.disabledReason, null);
  assert.equal(counts.batch, 1);
  assert.equal(counts.run, 1, "markReleaseWanted after re-enabling");
  assert.deepEqual(
    await database.all("SELECT id, state FROM notification_deliveries ORDER BY id"),
    [{ id: "dispatching", state: "dispatching" }, { id: "waiting", state: "dropped" }],
  );
});

test("regenerating an active destination does not mark releases again", async (t) => {
  const { store, counts } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER, topic: "abcdefghijklmnopqrstuvwxyz" }],
  });
  await store.createOrRegenerateNtfy(USER);
  assert.equal(counts.run, 0);
  assert.equal(counts.batch, 1);
  assert.equal(store.releaseSince(USER), undefined);
});

test("destination detail changes only for its owner and only when different", async (t) => {
  const { store, counts } = await fixture(t, {
    users: [{ id: USER, role: "user" }, { id: OTHER, role: "user" }],
    destinations: [{ id: "dest-1", owner: USER, detail: "titles" }],
  });
  assert.deepEqual(await store.setDestinationDetail(OTHER, "dest-1", "plain"), undefined);
  assert.deepEqual(await store.setDestinationDetail(USER, "missing", "plain"), undefined);
  assert.equal(counts.run, 0);

  assert.equal((await store.setDestinationDetail(USER, "dest-1", "titles"))?.detail, "titles");
  assert.equal(counts.run, 0);
  assert.equal((await store.setDestinationDetail(USER, "dest-1", "plain"))?.detail, "plain");
  assert.equal(counts.run, 1);
  assert.equal(store.ownedDestination(OTHER, "dest-1"), undefined);

  await store.removeDestination(OTHER, "dest-1");
  assert.ok(store.ownedDestination(USER, "dest-1"));
  await store.removeDestination(USER, "dest-1");
  assert.equal(store.ownedDestination(USER, "dest-1"), undefined);
});

test("stage skips every unwanted or undeliverable event", async (t) => {
  const scenarios: Array<{
    name: string;
    users: NotificationRecipient[];
    destinations: Array<{ id: string; owner: string; disabledReason?: string | null }>;
    event: ReturnType<typeof event>;
    available?: boolean;
  }> = [
    { name: "no destination", users: [{ id: USER, role: "user" }], destinations: [], event: event(USER, "none") },
    {
      name: "disabled destination",
      users: [{ id: USER, role: "user" }],
      destinations: [{ id: "d1", owner: USER, disabledReason: "gone" }],
      event: event(USER, "disabled-destination"),
    },
    {
      name: "kind switched off",
      users: [{ id: USER, role: "user" }],
      destinations: [{ id: "d2", owner: USER }],
      event: event(USER, "off", "download.completed"),
    },
    {
      name: "child recipient",
      users: [{ id: USER, role: "user", child: true }],
      destinations: [{ id: "d3", owner: USER }],
      event: event(USER, "child"),
    },
    {
      name: "disabled recipient",
      users: [{ id: USER, role: "user", disabled: true }],
      destinations: [{ id: "d4", owner: USER }],
      event: event(USER, "disabled-user"),
    },
    {
      name: "admin kind for user",
      users: [{ id: USER, role: "user" }],
      destinations: [{ id: "d5", owner: USER }],
      event: event(USER, "halt", "queue.halted"),
    },
    {
      name: "unavailable",
      users: [{ id: USER, role: "user" }],
      destinations: [],
      event: event(USER, "unavailable"),
      available: false,
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (subtest) => {
      const { store } = await fixture(subtest, scenario);
      assert.deepEqual(store.stage([scenario.event]), []);
    });
  }
});

test("one event creates one delivery, due at once, for one active destination", async (t) => {
  const { database, store } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }],
  });
  const statements = store.stage([event(USER, "released:1")]);
  assert.equal(statements.length, 3);
  await database.batch(statements);

  assert.deepEqual(await database.all("SELECT owner, kind, dedupe_key FROM notification_events"), [{
    owner: USER,
    kind: "episode.released",
    dedupe_key: "released:1",
  }]);
  assert.deepEqual(await database.all("SELECT destination, kind, state, attempts, due_at FROM notification_deliveries"), [{
    destination: "dest-1",
    kind: "episode.released",
    state: "waiting",
    attempts: 0,
    due_at: new Date(NOW).toISOString(),
  }]);
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_delivery_events"))?.count, 1);
});

test("events fold by recipient, destination and kind", async (t) => {
  const { database, store } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }],
  });
  await database.batch(store.stage([
    event(USER, "released:1"),
    event(USER, "released:2"),
  ]));
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_deliveries"))?.count, 1);
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_delivery_events"))?.count, 2);

  await database.batch(store.stage([event(USER, "failed:1", "download.failed")]));
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_deliveries"))?.count, 2);
});

test("replaying a committed event adds no event or second link", async (t) => {
  const { database, store } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }],
  });
  const staged = [event(USER, "released:same")];
  await database.batch(store.stage(staged));
  await database.batch(store.stage(staged));

  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_events"))?.count, 1);
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_deliveries"))?.count, 1);
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_delivery_events"))?.count, 1);
});

test("an attempted open delivery no longer folds a new event", async (t) => {
  const { database, store } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }],
  });
  await database.batch(store.stage([event(USER, "released:1")]));
  await database.run("UPDATE notification_deliveries SET attempts = 1");
  await database.batch(store.stage([event(USER, "released:2")]));

  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_deliveries"))?.count, 2);
});

test("events after an attempted message fold until its two minutes are over", async (t) => {
  const { database, store, setNow } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }, { id: "dest-2", owner: USER, kind: "push" }],
  });
  const waiting = () => database.all(
    "SELECT d.kind, d.due_at, COUNT(de.event_id) AS events FROM notification_deliveries d JOIN notification_delivery_events de ON de.delivery_id = d.id WHERE d.destination = 'dest-1' AND d.state = 'waiting' AND d.attempts = 0 GROUP BY d.id ORDER BY d.kind",
  );
  const iso = (offset: number) => new Date(NOW + offset).toISOString();

  await database.batch(store.stage([event(USER, "released:1")]));
  await database.run(
    "UPDATE notification_deliveries SET state = 'sent', attempts = 1, dispatched_at = ?, updated_at = ? WHERE destination = 'dest-1'",
    [iso(10_000), iso(50_000)],
  );

  setNow(NOW + 30_000);
  await database.batch(store.stage([event(USER, "released:2")]));
  setNow(NOW + 90_000);
  await database.batch(store.stage([event(USER, "released:3")]));
  await database.batch(store.stage([event(USER, "failed:1", "download.failed")]));
  assert.deepEqual(await waiting(), [
    { kind: "download.failed", due_at: iso(90_000), events: 1 },
    { kind: "episode.released", due_at: iso(10_000 + FOLD_MS), events: 2 },
  ]);

  await database.run(
    "UPDATE notification_deliveries SET state = 'sent', attempts = 1, dispatched_at = ?, updated_at = ? WHERE state = 'waiting'",
    [iso(130_000), iso(130_000)],
  );
  setNow(NOW + 130_000 + FOLD_MS + 1);
  await database.batch(store.stage([event(USER, "released:4")]));
  assert.deepEqual(await waiting(), [
    { kind: "episode.released", due_at: iso(130_000 + FOLD_MS + 1), events: 1 },
  ]);
});

test("a message that could not be delivered still opens the folding window", async (t) => {
  const { database, store, setNow } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }],
  });
  await database.batch(store.stage([event(USER, "released:1")]));
  await database.run(
    "UPDATE notification_deliveries SET attempts = 1, updated_at = ?",
    [new Date(NOW + 5_000).toISOString()],
  );
  setNow(NOW + 20_000);
  await database.batch(store.stage([event(USER, "released:2")]));
  assert.deepEqual(
    await database.all("SELECT due_at FROM notification_deliveries WHERE attempts = 0"),
    [{ due_at: new Date(NOW + 5_000 + FOLD_MS).toISOString() }],
  );
});

test("a message left empty and dropped does not hold the next one", async (t) => {
  const { database, store, setNow } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }],
  });
  await database.batch(store.stage([event(USER, "released:1")]));
  await database.run("UPDATE notification_deliveries SET state = 'dropped'");
  setNow(NOW + 20_000);
  await database.batch(store.stage([event(USER, "released:2")]));
  assert.deepEqual(
    await database.all("SELECT due_at FROM notification_deliveries WHERE state = 'waiting'"),
    [{ due_at: new Date(NOW + 20_000).toISOString() }],
  );
});

test("a clock set back holds a message for two minutes at most", async (t) => {
  const { database, store, setNow } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }],
  });
  await database.batch(store.stage([event(USER, "released:1")]));
  await database.run(
    "UPDATE notification_deliveries SET state = 'sent', attempts = 1, dispatched_at = ?, updated_at = ?",
    [new Date(NOW).toISOString(), new Date(NOW).toISOString()],
  );
  const back = NOW - 24 * 60 * 60_000;
  setNow(back);
  await database.batch(store.stage([event(USER, "released:2")]));
  assert.deepEqual(
    await database.all("SELECT due_at FROM notification_deliveries WHERE state = 'waiting'"),
    [{ due_at: new Date(back + FOLD_MS).toISOString() }],
  );
});

test("each active destination receives its own folded delivery", async (t) => {
  const { database, store } = await fixture(t, {
    destinations: [
      { id: "dest-1", owner: USER },
      { id: "dest-2", owner: USER, kind: "push" },
    ],
  });
  await database.batch(store.stage([event(USER, "released:1")]));
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_deliveries"))?.count, 2);
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM notification_delivery_events"))?.count, 2);
});

test("quiet hours delay ordinary events while urgent events bypass them", async (t) => {
  const now = Date.parse("2026-11-29T23:00:00.000Z");
  const { database, store } = await fixture(t, {
    users: [{ id: ADMIN, role: "admin" }],
    destinations: [{ id: "dest-1", owner: ADMIN }],
    now,
  });
  const prefs = store.prefsFor(ADMIN);
  prefs.quiet = { from: "22:00", to: "07:00" };
  await store.savePrefs(ADMIN, prefs);

  await database.batch(store.stage([event(ADMIN, "released:1")]));
  await database.batch(store.stage([event(ADMIN, "halt:1", "queue.halted")]));
  await database.batch(store.stage([event(ADMIN, "security:1", "security.adminSignIn")]));
  assert.deepEqual(
    await database.all("SELECT kind, due_at FROM notification_deliveries ORDER BY kind"),
    [
      { kind: "episode.released", due_at: "2026-11-30T07:00:00.000Z" },
      { kind: "queue.halted", due_at: "2026-11-29T23:00:00.000Z" },
      { kind: "security.adminSignIn", due_at: "2026-11-29T23:00:00.000Z" },
    ],
  );
});

test("deleting an account removes all of its notification rows and leaves another account's", async (t) => {
  const { database, store } = await fixture(t, {
    users: [{ id: USER, role: "user" }, { id: OTHER, role: "user" }],
    destinations: [
      { id: "dest-user", owner: USER },
      { id: "dest-other", owner: OTHER },
    ],
  });
  const userPrefs = defaultPrefs(false);
  userPrefs.events["download.completed"] = true;
  const otherPrefs = defaultPrefs(false);
  otherPrefs.events["download.completed"] = true;
  await store.savePrefs(USER, userPrefs);
  await store.savePrefs(OTHER, otherPrefs);
  await database.batch(store.stage([
    event(USER, "released:user"),
    event(OTHER, "released:other"),
  ]));

  await store.deleteAccount(USER);
  assert.deepEqual(await database.all("SELECT owner FROM notification_prefs"), [{ owner: OTHER }]);
  assert.deepEqual(await database.all("SELECT owner FROM notification_events"), [{ owner: OTHER }]);
  assert.deepEqual(await database.all("SELECT owner FROM notification_destinations"), [{ owner: OTHER }]);
  assert.deepEqual(
    await database.all("SELECT d.destination FROM notification_deliveries d JOIN notification_destinations x ON x.id = d.destination"),
    [{ destination: "dest-other" }],
  );
  assert.deepEqual(store.destinationsFor(USER), []);
});

test("pruning removes old finished deliveries and unreferenced events", async (t) => {
  const { database, store } = await fixture(t, {
    destinations: [{ id: "dest-1", owner: USER }],
  });
  const old = new Date(NOW - 31 * 24 * 60 * 60_000).toISOString();
  for (const id of ["old-free", "old-sent", "old-waiting"]) {
    await database.run(
      "INSERT INTO notification_events (id, owner, kind, subject, dedupe_key, created_at) VALUES (?, ?, 'episode.released', '{}', ?, ?)",
      [id, USER, id, old],
    );
  }
  await database.run(
    "INSERT INTO notification_deliveries (id, destination, kind, created_at, due_at, attempts, state, updated_at) VALUES ('sent', 'dest-1', 'episode.released', ?, ?, 0, 'sent', ?)",
    [old, old, old],
  );
  await database.run(
    "INSERT INTO notification_deliveries (id, destination, kind, created_at, due_at, attempts, state, updated_at) VALUES ('waiting', 'dest-1', 'download.failed', ?, ?, 0, 'waiting', ?)",
    [old, old, old],
  );
  await database.run("INSERT INTO notification_delivery_events (delivery_id, event_id) VALUES ('sent', 'old-sent'), ('waiting', 'old-waiting')");

  await store.prune();
  assert.deepEqual(await database.all("SELECT id FROM notification_deliveries"), [{ id: "waiting" }]);
  assert.deepEqual(await database.all("SELECT id FROM notification_events"), [{ id: "old-waiting" }]);
});

test("moving ntfy to another origin drops the token in the same write unless a new one comes with it", async (t) => {
  const { store, counts } = await fixture(t, { users: [{ id: ADMIN, role: "admin" }] });
  await store.saveNtfyChannel({ enabled: true, server: "https://ntfy.example", token: "old-token" });
  const writes = counts.run;

  await store.saveNtfyChannel({ server: "https://ntfy.example/sub/path" });
  assert.equal(store.ntfyChannel().token, "old-token", "a new path on the same origin keeps the token");

  await store.saveNtfyChannel({ server: "https://ntfy.example:8443" });
  assert.equal(store.ntfyChannel().token, "", "a new port is a new origin");
  assert.equal(counts.run, writes + 2, "address and token change in one write");

  await store.saveNtfyChannel({ server: "https://ntfy.example", token: "fresh-token" });
  await store.saveNtfyChannel({ server: "http://ntfy.example" });
  assert.equal(store.ntfyChannel().token, "", "a new scheme is a new origin");

  await store.saveNtfyChannel({ server: "https://ntfy.example", token: "fresh-token" });
  await store.saveNtfyChannel({ server: "https://other.example", token: "other-token" });
  assert.deepEqual(store.ntfyChannel(), { enabled: true, server: "https://other.example", allowLan: false, token: "other-token" });

  await store.saveNtfyChannel({ server: "" });
  assert.equal(store.ntfyChannel().token, "", "clearing the server drops the token");

  await store.saveNtfyChannel({ token: "set-before-server" });
  await store.saveNtfyChannel({ server: "https://ntfy.example" });
  assert.equal(store.ntfyChannel().token, "set-before-server", "a token entered before any server stays with the first server");
});

test("ntfy changes run one after another: a change sent during a write sees what that write stored", async (t) => {
  const { database } = await fixture(t, { users: [{ id: ADMIN, role: "admin" }] });
  let pause: { started: () => void; release: Promise<void> } | undefined;
  let failNext = false;
  const gated = new Proxy(database, {
    get(target, property) {
      if (property === "run") {
        return async (...args: Parameters<AppDatabase["run"]>) => {
          if (failNext) { failNext = false; throw new Error("disk went away"); }
          const gate = pause;
          pause = undefined;
          if (gate) { gate.started(); await gate.release; }
          return target.run(...args);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const store = new NotificationStore({ database: gated, users: () => [{ id: ADMIN, role: "admin" }], now: () => NOW, timeZone: () => "UTC" });
  await store.load();
  await store.saveNtfyChannel({ enabled: false, server: "https://a.example", token: "token-a" });

  let release!: () => void;
  let started!: () => void;
  const writing = new Promise<void>((resolve) => { started = resolve; });
  pause = { started, release: new Promise<void>((resolve) => { release = resolve; }) };
  const move = store.saveNtfyChannel({ server: "https://b.example" });
  await writing;
  const enable = store.saveNtfyChannel({ enabled: true });
  release();
  await Promise.all([move, enable]);

  const expected = { enabled: true, server: "https://b.example", allowLan: false, token: "" };
  assert.deepEqual(store.ntfyChannel(), expected);
  const reloaded = new NotificationStore({ database, users: () => [], now: () => NOW, timeZone: () => "UTC" });
  await reloaded.load();
  assert.deepEqual(reloaded.ntfyChannel(), expected);

  failNext = true;
  await assert.rejects(store.saveNtfyChannel({ allowLan: true }), /disk went away/);
  assert.deepEqual(store.ntfyChannel(), expected, "a failed write leaves memory as stored");
  await store.saveNtfyChannel({ allowLan: true });
  assert.equal(store.ntfyChannel().allowLan, true, "the next change is not blocked");
});
