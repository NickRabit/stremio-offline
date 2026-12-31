import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ClientAddress } from "./client-address.js";
import { SecurityNotifier } from "./notifications/security-events.js";
import { renderMessage } from "./notifications/render.js";
import { NotificationSender, type NotificationTransport } from "./notifications/sender.js";
import { NotificationStore } from "./notifications/store.js";
import { defaultPrefs } from "./notifications/types.js";
import { signInGuard, type SignInGuard } from "./sign-in-guard.js";
import { SignInHistory } from "./sign-in-history.js";
import { SignInPolicy, type LockKey } from "./sign-in-policy.js";
import { openAppDatabase, type AppDatabase } from "./storage/app-database.js";
import type { Store } from "./store.js";
import { newUserPermissions, type Role, type UserRecord } from "./users.js";

const ADMIN = "usr_00000001";
const ADMIN_TWO = "usr_00000002";
const USER = "usr_00000003";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const user = (id: string, role: Role): UserRecord => ({
  id,
  username: id,
  passwordHash: "",
  secret: `secret-${id}`,
  role,
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
});

const address = (value: string): ClientAddress => ({ resolved: true, address: value });
const key = (id = ADMIN): LockKey => ({ kind: "account", id });

interface Fixture {
  database: AppDatabase;
  users: UserRecord[];
  notifications: NotificationStore;
  security?: SecurityNotifier;
  policy: SignInPolicy;
  history: SignInHistory;
  guard: SignInGuard;
  now: { value: number };
  addDestination(owner: string): Promise<void>;
  fail(source: string, account?: string): Promise<string | undefined>;
}

async function fixture(
  t: TestContext,
  options: {
    users?: UserRecord[];
    destinations?: string[];
    storedPrefs?: Array<{ owner: string; data: unknown }>;
    security?: boolean;
  } = {},
): Promise<Fixture> {
  const directory = await mkdtemp(path.join(tmpdir(), "sign-in-alerts-"));
  const database = await openAppDatabase({ dataDir: directory });
  const users = options.users ?? [user(ADMIN, "admin")];
  for (const owner of options.destinations ?? []) {
    await database.run(
      "INSERT INTO notification_destinations (id, owner, kind, detail, topic, disabled_reason, created_at) VALUES (?, ?, 'ntfy', 'plain', ?, NULL, ?)",
      [`dest-${owner}`, owner, `topic-${owner}`, new Date().toISOString()],
    );
  }
  for (const prefs of options.storedPrefs ?? []) {
    await database.run(
      "INSERT INTO notification_prefs (owner, data, updated_at) VALUES (?, ?, ?)",
      [prefs.owner, JSON.stringify(prefs.data), new Date().toISOString()],
    );
  }
  const now = { value: Date.now() };
  let notificationId = 0;
  const notifications = new NotificationStore({
    database,
    users: () => users,
    now: () => now.value,
    timeZone: () => "UTC",
    newId: () => `notification-${++notificationId}`,
  });
  await notifications.load();
  let policyId = 0;
  const policy = new SignInPolicy({
    now: () => now.value,
    newId: () => `policy-${++policyId}`,
  });
  let historyId = 0;
  const history = new SignInHistory({
    now: () => now.value,
    newId: () => `signin-${++historyId}`,
  });
  policy.attachDatabase(database);
  history.attachDatabase(database);
  await policy.exclusive(async () => undefined);
  const security = options.security === false
    ? undefined
    : new SecurityNotifier({
        database,
        notifications,
        users: () => users,
        settings: () => ({}),
        transports: {},
        language: () => "en",
        now: () => now.value,
      });
  const guard = signInGuard({
    store: { users: () => users } as unknown as Store,
    signInHistory: history,
    signInPolicy: policy,
    security,
  });
  t.after(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    database,
    users,
    notifications,
    security,
    policy,
    history,
    guard,
    now,
    async addDestination(owner) {
      await database.run(
        "INSERT INTO notification_destinations (id, owner, kind, detail, topic, disabled_reason, created_at) VALUES (?, ?, 'ntfy', 'plain', ?, NULL, ?)",
        [`dest-${owner}`, owner, `topic-${owner}`, new Date(now.value).toISOString()],
      );
      await notifications.load();
    },
    fail: (source, account = ADMIN) => guard.run((gate) =>
      gate.failure({
        outcome: "password_failed",
        address: address(source),
        userId: account,
        typedName: "owner",
      }, key(account))),
  };
}

const failTimes = async (value: Fixture, source: string, count: number, account = ADMIN) => {
  for (let index = 0; index < count; index += 1) await value.fail(source, account);
};

const senderFor = (value: Fixture, transport: NotificationTransport) => new NotificationSender({
  database: value.database,
  store: value.notifications,
  access: {
    users: () => value.users,
    prefsFor: (owner) => value.notifications.prefsFor(owner),
    addons: () => [],
    libraries: () => [],
  },
  language: () => "en",
  transports: { ntfy: transport },
  now: () => value.now.value,
  timeZone: () => "UTC",
  restricted: () => false,
});

const suppressBurst = (value: Fixture, source: string) => value.database.run(
  "INSERT INTO sign_in_bursts (id, source, at) VALUES (?, ?, ?)",
  [`suppressed-${source}`, source, value.now.value],
);

const eventRows = (value: Fixture, kind?: string) => value.database.all<{
  owner: string;
  kind: string;
  subject: string;
  dedupe_key: string;
}>(`SELECT owner, kind, subject, dedupe_key FROM notification_events${kind ? " WHERE kind = ?" : ""} ORDER BY owner, kind, dedupe_key`, kind ? [kind] : []);

test("automatic bans stay committed without recipients and alert every eligible administrator", async (t) => {
  await t.test("no destination", async (subtest) => {
    const value = await fixture(subtest);
    await suppressBurst(value, "203.0.113.10");
    await failTimes(value, "203.0.113.10", 20);
    assert.equal((await value.database.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sign_in_bans WHERE kind = 'auto'",
    ))?.count, 1);
    assert.deepEqual(await eventRows(value), []);
    const ban = (await value.policy.listBans())[0]!;
    await value.addDestination(ADMIN);
    await value.policy.exclusive(async (view) => {
      await view.commit(await value.security!.stageSignIn("security.signInBan", ban.id));
    });
    assert.deepEqual(await eventRows(value), []);
    assert.deepEqual(await value.database.all("SELECT id FROM notification_deliveries"), []);
  });

  await t.test("two administrators", async (subtest) => {
    const value = await fixture(subtest, {
      users: [user(ADMIN, "admin"), user(ADMIN_TWO, "admin")],
      destinations: [ADMIN, ADMIN_TWO],
    });
    await suppressBurst(value, "203.0.113.10");
    await failTimes(value, "203.0.113.10", 20);
    const ban = await value.database.get<{ id: string }>(
      "SELECT id FROM sign_in_bans WHERE kind = 'auto'",
    );
    assert.ok(ban);
    assert.deepEqual(await eventRows(value, "security.signInBan"), [
      {
        owner: ADMIN,
        kind: "security.signInBan",
        subject: JSON.stringify({ eventId: ban.id }),
        dedupe_key: `security.signInBan:${ban.id}`,
      },
      {
        owner: ADMIN_TWO,
        kind: "security.signInBan",
        subject: JSON.stringify({ eventId: ban.id }),
        dedupe_key: `security.signInBan:${ban.id}`,
      },
    ]);
  });
});

test("a destination added later does not receive an already committed ban", async (t) => {
  const value = await fixture(t, {
    users: [user(ADMIN, "admin"), user(ADMIN_TWO, "admin")],
    destinations: [ADMIN],
  });
  await suppressBurst(value, "203.0.113.20");
  await failTimes(value, "203.0.113.20", 20);
  const firstBan = await value.database.get<{ id: string }>(
    "SELECT id FROM sign_in_bans WHERE kind = 'auto'",
  );
  assert.ok(firstBan);
  assert.deepEqual((await eventRows(value, "security.signInBan")).map((row) => row.owner), [ADMIN]);

  const sent: string[] = [];
  const sender = senderFor(value, { async send(destination) { sent.push(destination.id); return { ok: true }; } });
  value.now.value = Date.parse((await value.database.get<{ due_at: string }>(
    "SELECT due_at FROM notification_deliveries",
  ))!.due_at);
  await sender.runOnce();
  assert.deepEqual(sent, [`dest-${ADMIN}`]);
  const deliveries = () => value.database.all("SELECT id, destination FROM notification_deliveries ORDER BY id");
  const originalDeliveries = await deliveries();
  assert.equal(originalDeliveries.length, 1);
  await value.addDestination(ADMIN_TWO);
  await value.policy.exclusive(async (view) => {
    const replay = await value.security!.stageSignIn("security.signInBan", firstBan.id);
    await view.commit(replay);
  });
  assert.deepEqual(await deliveries(), originalDeliveries);
  value.now.value += HOUR;
  await sender.runOnce();
  assert.deepEqual(sent, [`dest-${ADMIN}`]);
  assert.deepEqual((await eventRows(value, "security.signInBan")).map((row) => row.owner), [ADMIN]);

  await value.policy.removeBan(firstBan.id, ADMIN);
  await failTimes(value, "203.0.113.20", 20);
  const secondBan = await value.database.get<{ id: string }>(
    "SELECT id FROM sign_in_bans WHERE kind = 'auto' AND id <> ?",
    [firstBan.id],
  );
  assert.ok(secondBan);
  assert.deepEqual(
    (await eventRows(value, "security.signInBan"))
      .filter((row) => row.dedupe_key === `security.signInBan:${secondBan.id}`)
      .map((row) => row.owner),
    [ADMIN, ADMIN_TWO],
  );
});

test("allow-listed failures alert on a burst and never trigger a source ban", async (t) => {
  const value = await fixture(t, { destinations: [ADMIN] });
  const source = "203.0.113.31";
  const exception = await value.policy.addException({
    range: source,
    actor: { id: ADMIN, address: address("198.51.100.1") },
  });
  await failTimes(value, source, 9);
  assert.deepEqual(await eventRows(value), []);
  await value.fail(source);
  assert.equal((await eventRows(value, "security.signInBurst")).length, 1);
  await failTimes(value, source, 10);
  assert.deepEqual(await value.policy.listBans(), []);
  assert.equal((await eventRows(value)).length, 1);
  await value.policy.removeException(exception.id, ADMIN);
  await value.fail(source);
  assert.deepEqual(await value.policy.listBans(), []);
});

test("ten failures create one burst per source and hour without banning", async (t) => {
  const value = await fixture(t, {
    users: [user(ADMIN, "admin"), user(ADMIN_TWO, "admin")],
    destinations: [ADMIN, ADMIN_TWO],
  });
  await failTimes(value, "203.0.113.30", 10);
  const bursts = await value.database.all<{ id: string; source: string; at: number }>(
    "SELECT id, source, at FROM sign_in_bursts",
  );
  assert.equal(bursts.length, 1);
  assert.equal(bursts[0]!.source, "203.0.113.30");
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM sign_in_bans",
  ))?.count, 0);
  const burstEvents = await eventRows(value, "security.signInBurst");
  assert.deepEqual(burstEvents.map((row) => row.owner), [ADMIN, ADMIN_TWO]);
  for (const row of burstEvents) {
    assert.equal(row.subject, JSON.stringify({ eventId: bursts[0]!.id }));
    assert.equal(row.dedupe_key, `security.signInBurst:${bursts[0]!.id}`);
  }

  await failTimes(value, "203.0.113.30", 9);
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM sign_in_bursts",
  ))?.count, 1);
  assert.equal((await eventRows(value, "security.signInBurst")).length, 2);

  // Within the hour another run of ten (counters cleared, as an unban does) raises no second burst.
  await value.database.run("DELETE FROM sign_in_source_failures WHERE source = ?", ["203.0.113.30"]);
  await failTimes(value, "203.0.113.30", 10);
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM sign_in_bursts",
  ))?.count, 1);

  value.now.value += HOUR;
  await value.database.run("DELETE FROM sign_in_source_failures WHERE source = ?", ["203.0.113.30"]);
  await failTimes(value, "203.0.113.30", 10);
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM sign_in_bursts",
  ))?.count, 2);
  assert.equal((await eventRows(value, "security.signInBurst")).length, 4);
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM sign_in_bans",
  ))?.count, 0);
});

test("quiet hours fold two ban alerts into one generic delivery", async (t) => {
  const value = await fixture(t, { destinations: [ADMIN] });
  // The window leaves out the minute before midnight, so the test must not start in it.
  value.now.value = new Date(new Date().setUTCHours(12, 0, 0, 0)).getTime();
  const prefs = defaultPrefs(true);
  prefs.quiet = { from: "00:00", to: "23:59" };
  await value.notifications.savePrefs(ADMIN, prefs);
  await suppressBurst(value, "203.0.113.40");
  await suppressBurst(value, "203.0.113.41");
  await failTimes(value, "203.0.113.40", 20);
  await failTimes(value, "203.0.113.41", 20);

  assert.equal((await eventRows(value, "security.signInBan")).length, 2);
  const delivery = await value.database.get<{ due_at: string; state: string }>(
    "SELECT due_at, state FROM notification_deliveries WHERE kind = 'security.signInBan'",
  );
  assert.ok(delivery);
  assert.equal(delivery.state, "waiting");
  value.now.value = Date.parse(delivery.due_at);

  const sent: string[] = [];
  const transport: NotificationTransport = {
    async send(_destination, message) {
      sent.push(message.body);
      return { ok: true };
    },
  };
  const sender = senderFor(value, transport);
  await sender.runOnce();
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.includes("2 sign-in sources were banned."));
  assert.ok(!sent[0]!.includes("203.0.113.40"));

  const subjects = (await eventRows(value, "security.signInBan")).map((row) => JSON.parse(row.subject) as Record<string, unknown>);
  assert.ok(renderMessage("security.signInBan", subjects, "plain", "cs").body
    .includes("2 zdroje přihlášení byly zablokovány."));
  assert.ok(subjects.every((subject) => Object.keys(subject).join() === "eventId"));
});

test("new administrator addresses alert after the first success and respect preferences", async (t) => {
  const value = await fixture(t, {
    users: [user(ADMIN, "admin"), user(ADMIN_TWO, "admin"), user(USER, "user")],
    destinations: [ADMIN, ADMIN_TWO],
  });
  const record = (source: string, userId: string) => value.guard.run((gate) =>
    gate.record({ outcome: "success", address: address(source), userId }));

  assert.ok(await record("203.0.113.50", ADMIN));
  assert.deepEqual(await eventRows(value, "security.newAdminAddress"), []);
  const secondId = await record("203.0.113.51", ADMIN);
  assert.ok(secondId);
  assert.deepEqual(
    (await eventRows(value, "security.newAdminAddress")).map((row) => row.owner),
    [ADMIN, ADMIN_TWO],
  );
  assert.ok((await eventRows(value, "security.newAdminAddress")).every((row) =>
    row.subject === JSON.stringify({ eventId: secondId })));

  assert.ok(await record("203.0.113.51", ADMIN));
  assert.equal((await eventRows(value, "security.newAdminAddress")).length, 2);
  // A plain account with a seen address signs in from a second one: still no administrator alert.
  assert.ok(await record("203.0.113.60", USER));
  assert.ok(await record("203.0.113.52", USER));
  assert.equal((await eventRows(value, "security.newAdminAddress")).length, 2);

  const preferences = value.notifications.prefsFor(ADMIN);
  preferences.events["security.newAdminAddress"] = false;
  await value.notifications.savePrefs(ADMIN, preferences);
  const issuedId = await value.guard.run((gate) =>
    gate.issue(
      { outcome: "success", address: address("203.0.113.53"), userId: ADMIN },
      { id: "issuance-1", at: value.now.value },
    ));
  assert.ok(issuedId);
  assert.deepEqual(
    (await eventRows(value, "security.newAdminAddress")).map((row) => row.owner),
    [ADMIN, ADMIN_TWO, ADMIN_TWO],
  );
});

test("stored preferences gain enabled sign-in alerts for administrators only", async (t) => {
  const value = await fixture(t, {
    users: [user(ADMIN, "admin"), user(USER, "user")],
    storedPrefs: [
      { owner: ADMIN, data: { events: { "episode.released": false } } },
      { owner: USER, data: { events: { "episode.released": false } } },
    ],
  });
  for (const kind of ["security.signInBan", "security.signInBurst", "security.newAdminAddress"] as const) {
    assert.equal(value.notifications.prefsFor(ADMIN).events[kind], true, kind);
    assert.equal(value.notifications.prefsFor(USER).events[kind], false, kind);
  }
});

test("a committed burst stands when notifications are unavailable", async (t) => {
  const value = await fixture(t, { security: false });
  await failTimes(value, "203.0.113.60", 10);
  assert.equal((await value.database.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM sign_in_bursts",
  ))?.count, 1);
  assert.deepEqual(await eventRows(value), []);
});

test("the new-address alert follows history's own clock and seeds silently after the baseline", async (t) => {
  const value = await fixture(t, {
    users: [user(ADMIN, "admin"), user(ADMIN_TWO, "admin")],
    destinations: [ADMIN, ADMIN_TWO],
  });
  const record = (source: string) => value.guard.run((gate) =>
    gate.record({ outcome: "success", address: address(source), userId: ADMIN }));
  assert.ok(await record("203.0.113.70"));
  // Every observation aged out: the next success seeds the baseline again, as history marks it.
  value.now.value += 31 * 24 * HOUR;
  const id = await record("203.0.113.71");
  const row = await value.database.get<{ new_address: number }>("SELECT new_address FROM sign_in_attempts WHERE id = ?", [id!]);
  assert.equal(row?.new_address, 0);
  assert.deepEqual(await eventRows(value, "security.newAdminAddress"), []);
});
