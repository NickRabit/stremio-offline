import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createSession, readSession, rotatedSessionCookie, SESSION_COOKIE, type SessionInfo } from "./auth.js";
import type { ClientAddress } from "./client-address.js";
import { DeviceRegistry, deviceKind, readDeviceNameHeader, secretTag } from "./devices.js";
import { AppError } from "./errors.js";
import { openAppDatabase, type AppDatabase, type SqlValue } from "./storage/app-database.js";
import type { UserRecord } from "./users.js";

const DAY = 24 * 3_600_000;
const START = Date.UTC(2026, 11, 15, 10);
const TV = "okhttp/5.5.1";
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const home: ClientAddress = { resolved: true, address: "192.168.1.20" };
const away: ClientAddress = { resolved: true, address: "203.0.113.9" };

const account = (over: Partial<UserRecord> = {}): UserRecord => ({
  id: "usr_00000001",
  username: "owner",
  passwordHash: "scrypt$aa$bb",
  secret: "secret-one",
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const session = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  userId: "usr_00000001", sid: "sid-1", expiresAt: START + 30 * DAY, maxExpiresAt: START + 30 * DAY, remember: true, ...over,
});

/** Counts the statements that reach SQLite, so a test can say a request wrote nothing. */
const counting = (database: AppDatabase) => {
  const writes: string[] = [];
  const wrapped: AppDatabase = {
    get info() { return database.info; },
    get state() { return database.state; },
    run: (sql: string, params?: SqlValue[]) => { writes.push(sql.trim().split(/\s+/)[0]!); return database.run(sql, params); },
    get: (sql, params) => database.get(sql, params),
    all: (sql, params) => database.all(sql, params),
    batch: (statements) => { for (const statement of statements) writes.push(statement.sql.trim().split(/\s+/)[0]!); return database.batch(statements); },
    close: () => database.close(),
  };
  return { wrapped, writes };
};

const setup = async (t: TestContext, homeNetworks: () => readonly string[] = () => []) => {
  const dir = await mkdtemp(path.join(tmpdir(), "devices-"));
  const database = await openAppDatabase({ dataDir: dir });
  // A second connection, as after a restart, closes before the folder goes: Windows will not
  // delete an open database file.
  const reopened: AppDatabase[] = [];
  t.after(async () => {
    for (const extra of reopened) await extra.close();
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });
  const reopen = async () => {
    const extra = await openAppDatabase({ dataDir: dir });
    reopened.push(extra);
    return extra;
  };
  const clock = { value: START };
  const { wrapped, writes } = counting(database);
  const registry = new DeviceRegistry({ now: () => clock.value, homeNetworks });
  await registry.attachDatabase(wrapped);
  const settle = () => database.get("SELECT 1");
  return { dir, database, registry, clock, writes, settle, reopen };
};

const seen = (registry: DeviceRegistry, info: SessionInfo, user: UserRecord, identify: boolean, extra: { userAgent?: string; name?: string | null; address?: ClientAddress } = {}) =>
  registry.observe({
    info, user, identify,
    userAgent: extra.userAgent ?? TV,
    reportedName: extra.name ?? null,
    address: () => extra.address ?? home,
  });

test("the iPhone and iPad apps are phones", () => {
  assert.equal(deviceKind("iPhone app"), "phone");
  assert.equal(deviceKind("iPad app"), "phone");
});

test("a device is listed from its first /me, and a media read alone creates nothing", async (t) => {
  const { registry } = await setup(t);
  const user = account();
  seen(registry, session(), user, false, { userAgent: "AppleCoreMedia/1.0" });
  assert.equal(registry.list(user.id, [user], { playing: new Set() }).length, 0);
  seen(registry, session(), user, true, { name: "Living room TV" });
  const [device] = registry.list(user.id, [user], { playing: new Set(["sid-1"]), currentKey: "sid-1" });
  assert.equal(device!.name, "Living room TV");
  assert.equal(device!.description, "Android TV app");
  assert.equal(device!.kind, "tv");
  assert.equal(device!.home, true);
  assert.equal(device!.playing, true);
  assert.equal(device!.current, true);
});

test("requests on the same day write nothing after the first; a new day writes the row once", async (t) => {
  const { registry, clock, writes, settle } = await setup(t);
  const user = account();
  seen(registry, session(), user, true);
  await settle();
  assert.deepEqual(writes, ["INSERT"]);
  for (let index = 0; index < 50; index += 1) {
    clock.value += 60_000;
    seen(registry, session(), user, index % 5 === 0, { address: index % 2 ? away : home });
  }
  await settle();
  assert.deepEqual(writes, ["INSERT"], "segments, polls and a phone changing networks stay in memory");
  const listed = registry.list(user.id, [user], { playing: new Set() })[0]!;
  assert.equal(listed.lastSeenAt, clock.value, "last seen comes from memory");
  clock.value = START + DAY;
  seen(registry, session(), user, false);
  seen(registry, session(), user, false);
  await settle();
  assert.deepEqual(writes, ["INSERT", "INSERT"]);
});

test("a renewed expiry, a new name or a better description is written; the same answer is not", async (t) => {
  const { registry, clock, writes, settle } = await setup(t);
  const user = account();
  seen(registry, session(), user, true, { userAgent: SAFARI });
  seen(registry, session({ expiresAt: START + 30 * DAY + 60_000 }), user, false);
  await settle();
  assert.equal(writes.length, 1, "a minute of expiry drift is not worth a write");
  clock.value += 3_600_000;
  seen(registry, session({ expiresAt: START + 31 * DAY }), user, false);
  seen(registry, session({ expiresAt: START + 31 * DAY }), user, true, { userAgent: SAFARI, name: "Phone" });
  seen(registry, session({ expiresAt: START + 31 * DAY }), user, true, { userAgent: "Unknown thing", name: "Phone" });
  await settle();
  assert.equal(writes.length, 3);
  const [device] = registry.list(user.id, [user], { playing: new Set() });
  assert.equal(device!.name, "Phone");
  assert.equal(device!.description, "Safari · iOS");
  assert.equal(device!.kind, "phone");
});

test("a session id that changes on the same device moves its row instead of adding one", async (t) => {
  const { registry } = await setup(t);
  const parent = account();
  const child = account({ id: "usr_00000002", username: "kid", secret: "secret-kid", child: true });
  const users = [parent, child];
  seen(registry, session(), parent, true);
  // A password change: a new secret, a new sid, the same device key.
  const rotated = { ...parent, secret: "secret-two" };
  seen(registry, session({ sid: "sid-2", device: "sid-1" }), rotated, false);
  assert.equal(registry.list(parent.id, [rotated, child], { playing: new Set() }).length, 1);
  // A profile switch: the device now belongs to the child.
  seen(registry, session({ userId: child.id, sid: "sid-3", device: "sid-1" }), child, false);
  assert.equal(registry.list(parent.id, [rotated, child], { playing: new Set() }).length, 0);
  assert.equal(registry.list(child.id, users, { playing: new Set() }).length, 1);
});

test("a row stops listing once its session cannot sign in, and pruning removes it from disk", async (t) => {
  const { registry, clock, database, settle } = await setup(t);
  const user = account({ revoked: {} });
  seen(registry, session({ sid: "a" }), user, true);
  seen(registry, session({ sid: "b" }), user, true);
  seen(registry, session({ sid: "c", expiresAt: START + DAY, maxExpiresAt: START + DAY }), user, true);
  seen(registry, session({ sid: "d" }), user, true);
  assert.equal(registry.counts([user]).get(user.id), 4);
  clock.value = START + 3 * DAY;
  const changed = { ...user, revoked: { b: START + 30 * DAY } };
  assert.deepEqual(registry.list(user.id, [changed], { playing: new Set() }).map((device) => device.id).length, 2);
  assert.equal(registry.counts([{ ...changed, secret: "rotated" }]).get(user.id), undefined, "another secret ends every row signed with the old one");
  assert.equal(registry.counts([{ ...changed, disabled: true }]).get(user.id), undefined);
  await registry.prune([changed]);
  await settle();
  const left = await database.all<{ sid: string }>("SELECT sid FROM devices ORDER BY sid");
  assert.deepEqual(left.map((row) => row.sid), ["a", "d"]);
});

test("rows come back from SQLite after a restart, names included", async (t) => {
  const { registry, reopen, settle } = await setup(t);
  const user = account();
  seen(registry, session(), user, true, { name: "Living room TV" });
  const [listed] = registry.list(user.id, [user], { playing: new Set() });
  assert.ok(await registry.rename(user.id, listed!.id, "Kitchen", [user]));
  await settle();
  const reopened = await reopen();
  const after = new DeviceRegistry({ now: () => START, homeNetworks: () => [] });
  await after.attachDatabase(reopened);
  const [device] = after.list(user.id, [user], { playing: new Set() });
  assert.equal(device!.name, "Kitchen");
  assert.equal(device!.reportedName, "Living room TV");
  assert.equal(device!.id, listed!.id);
});

test("shutdown writes the last use held in memory, so a restart does not move it back to the morning", async (t) => {
  const { registry, clock, writes, reopen, settle } = await setup(t);
  const user = account();
  const other = account({ id: "usr_00000002", secret: "secret-two" });
  seen(registry, session(), user, true);
  seen(registry, session({ userId: other.id, sid: "sid-2" }), other, true);
  clock.value += 5 * 3_600_000;
  seen(registry, session(), user, false, { address: away });
  await settle();
  writes.length = 0;
  assert.deepEqual([...registry.lastUse([user, other])], [[user.id, clock.value], [other.id, START]]);
  await registry.flush();
  assert.deepEqual(writes, ["INSERT"], "only the device used since its row was written");
  await registry.flush();
  assert.deepEqual(writes, ["INSERT"]);
  const after = new DeviceRegistry({ now: () => clock.value, homeNetworks: () => [] });
  await after.attachDatabase(await reopen());
  const [device] = after.list(user.id, [user], { playing: new Set() });
  assert.equal(device!.lastSeenAt, clock.value);
  assert.equal(device!.address, away.address);
});

test("an account's last use leaves out devices that no longer sign it in", async (t) => {
  const { registry, clock } = await setup(t);
  const user = account();
  seen(registry, session(), user, true);
  clock.value += 3_600_000;
  assert.equal(registry.lastUse([user]).get(user.id), START);
  assert.equal(registry.lastUse([{ ...user, secret: "rotated" }]).has(user.id), false);
  assert.equal(registry.lastUse([{ ...user, disabled: true }]).has(user.id), false);
});

test("forgetting an account keeps the device that asked", async (t) => {
  const { registry, database, settle } = await setup(t);
  const user = account();
  seen(registry, session({ sid: "a" }), user, true);
  seen(registry, session({ sid: "b" }), user, true);
  seen(registry, session({ sid: "c" }), user, true);
  registry.forgetAccount(user.id, "b");
  await settle();
  assert.deepEqual((await database.all<{ sid: string }>("SELECT sid FROM devices")).map((row) => row.sid), ["b"]);
});

test("without a database the list lives in memory", () => {
  const registry = new DeviceRegistry({ now: () => START, homeNetworks: () => [] });
  const user = account();
  seen(registry, session(), user, true);
  assert.equal(registry.persistent, false);
  assert.equal(registry.counts([user]).get(user.id), 1);
});

test("a row re-issued under a new secret keeps its name through pruning until the device is back", async (t) => {
  const { registry, clock } = await setup(t);
  const user = account();
  seen(registry, session(), user, true);
  const [listed] = registry.list(user.id, [user], { playing: new Set() });
  await registry.rename(user.id, listed!.id, "Obývák", [user]);
  // The password changed on this device; the middleware saw the request before the route
  // rotated the secret, so the row still carries the old one.
  const rotated = { ...user, secret: "secret-two" };
  clock.value += 12 * 3_600_000;
  await registry.prune([rotated]);
  seen(registry, session({ sid: "sid-2", device: "sid-1" }), rotated, false);
  assert.equal(registry.list(user.id, [rotated], { playing: new Set() })[0]?.name, "Obývák");
  // A row that never comes back goes after the grace.
  seen(registry, session({ sid: "other" }), user, true);
  clock.value += 3 * DAY;
  await registry.prune([rotated]);
  assert.deepEqual(registry.list(user.id, [rotated], { playing: new Set() }).map((device) => device.name), ["Obývák"]);
  assert.equal(registry.counts([user]).get(user.id), undefined, "the old row is gone, not only hidden");
});

test("a start without a name header keeps the device's name, an empty header clears it", async (t) => {
  const { registry, writes, settle } = await setup(t);
  const user = account();
  seen(registry, session(), user, true, { name: "Obývák" });
  // The desktop shell checks the session after a sign-in without the page's header.
  registry.observe({ info: session(), user, identify: true, userAgent: TV, address: () => home });
  await settle();
  assert.equal(writes.length, 1);
  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.name, "Obývák");
  registry.observe({ info: session(), user, identify: true, userAgent: TV, reportedName: null, address: () => home });
  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.name, null);
});

test("a profile switch leaves the list name and the notifications with the account they belonged to", async (t) => {
  const { registry } = await setup(t);
  const parent = account();
  const child = account({ id: "usr_00000002", username: "kid", secret: "secret-kid", child: true });
  seen(registry, session(), parent, true, { name: "Obývák" });
  const [listed] = registry.list(parent.id, [parent], { playing: new Set() });
  await registry.rename(parent.id, listed!.id, "Táta", [parent]);
  registry.linkPush("sid-1", "https://push.example/abc");
  seen(registry, session({ userId: child.id, sid: "sid-2", device: "sid-1" }), child, false);
  const [moved] = registry.list(child.id, [parent, child], { playing: new Set() });
  assert.equal(moved!.name, "Obývák");
  assert.equal(registry.find(child.id, moved!.id, [parent, child])!.pushEndpoint, null);
});

test("the token ceiling and the notification link are kept, and a link moves rather than doubles", async (t) => {
  const { registry, reopen, settle, writes } = await setup(t);
  const user = account();
  seen(registry, session({ maxExpiresAt: START + 365 * DAY }), user, true);
  seen(registry, session({ sid: "two" }), user, true);
  registry.linkPush("sid-1", "https://push.example/abc");
  registry.linkPush("sid-1", "https://push.example/abc");
  await settle();
  assert.equal(writes.length, 3, "linking the same subscription again writes nothing");
  registry.linkPush("two", "https://push.example/abc");
  await settle();
  const reopened = await reopen();
  const after = new DeviceRegistry({ now: () => START, homeNetworks: () => [] });
  await after.attachDatabase(reopened);
  const [first, second] = after.list(user.id, [user], { playing: new Set() }).sort((a, b) => a.firstSeenAt - b.firstSeenAt || a.id.localeCompare(b.id));
  const found = [first, second].map((device) => after.find(user.id, device!.id, [user])!);
  const one = found.find((device) => device.sid === "sid-1")!;
  const two = found.find((device) => device.sid === "two")!;
  assert.equal(one.maxExpiresAt, START + 365 * DAY);
  assert.equal(one.pushEndpoint, null);
  assert.equal(two.pushEndpoint, "https://push.example/abc");
});

test("an older cookie of the same session neither shortens its expiry nor writes", async (t) => {
  const { registry, settle, writes } = await setup(t);
  const user = account();
  const original = session({ expiresAt: START + 30 * DAY, maxExpiresAt: START + 30 * DAY });
  const renewed = session({ expiresAt: START + 365 * DAY, maxExpiresAt: START + 365 * DAY });
  seen(registry, original, user, true);
  seen(registry, renewed, user, false);
  await settle();
  const before = writes.length;
  for (let round = 0; round < 5; round += 1) {
    seen(registry, original, user, false);
    seen(registry, renewed, user, false);
  }
  await settle();
  assert.equal(writes.length, before, "the two cookies do not take turns writing");
  const [listed] = registry.list(user.id, [user], { playing: new Set() });
  assert.equal(registry.find(user.id, listed!.id, [user])!.maxExpiresAt, START + 365 * DAY);
});

test("a device handed a rotated cookie keeps its row through pruning without another request", async (t) => {
  const { registry, clock } = await setup(t);
  const user = account();
  seen(registry, session(), user, true);
  const [listed] = registry.list(user.id, [user], { playing: new Set() });
  await registry.rename(user.id, listed!.id, "Obývák", [user]);
  const rotated = { ...user, secret: "secret-two" };
  registry.adopt("sid-1", { userId: user.id, sid: "sid-2", secret: rotated.secret, expiresAt: START + 30 * DAY, maxExpiresAt: START + 30 * DAY });
  clock.value += 5 * DAY;
  await registry.prune([rotated]);
  assert.deepEqual(registry.list(user.id, [rotated], { playing: new Set() }).map((device) => device.name), ["Obývák"]);
});

test("a rename that cannot be saved fails and keeps the old name", async (t) => {
  const { registry, database } = await setup(t);
  const user = account();
  seen(registry, session(), user, true, { name: "Obývák" });
  const [listed] = registry.list(user.id, [user], { playing: new Set() });
  await database.close();
  await assert.rejects(registry.rename(user.id, listed!.id, "Ložnice", [user]));
  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.name, "Obývák");
});

test("a failed rename undoes only itself, not a later one that landed", async (t) => {
  const { registry } = await setup(t);
  const user = account();
  seen(registry, session(), user, true);
  const [listed] = registry.list(user.id, [user], { playing: new Set() });
  const failing = (registry as unknown as { save: (row: unknown) => Promise<void> });
  const save = failing.save.bind(registry);
  let release!: (error?: Error) => void;
  failing.save = () => new Promise<void>((done, fail) => { release = (error) => error ? fail(error) : done(); });
  const first = registry.rename(user.id, listed!.id, "Ložnice", [user]);
  const releaseFirst = release;
  failing.save = save;
  await registry.rename(user.id, listed!.id, "Obývák", [user]);
  releaseFirst(new Error("disk"));
  await assert.rejects(first);
  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.name, "Obývák");
});

test("unlinking a subscription touches only the account that removed it", async (t) => {
  const { registry } = await setup(t);
  const parent = account();
  const other = account({ id: "usr_00000002", username: "other", secret: "secret-other" });
  seen(registry, session(), parent, true);
  seen(registry, session({ userId: other.id, sid: "sid-o" }), other, true);
  registry.linkPush("sid-o", "https://push.example/shared");
  registry.unlinkPush(parent.id, "https://push.example/shared");
  const [row] = registry.list(other.id, [parent, other], { playing: new Set() });
  assert.equal(registry.find(other.id, row!.id, [parent, other])!.pushEndpoint, "https://push.example/shared");
});

test("a session's widest expiry is what an older cookie's sign-out revokes for", async (t) => {
  const { registry } = await setup(t);
  const user = account();
  const older = session({ expiresAt: START + 30 * DAY, maxExpiresAt: START + 30 * DAY });
  seen(registry, session({ expiresAt: START + 365 * DAY, maxExpiresAt: START + 365 * DAY }), user, true);
  assert.equal(registry.widest("sid-1", older).maxExpiresAt, START + 365 * DAY);
  assert.equal(registry.widest("sid-1", { ...older, sid: "another" }).maxExpiresAt, START + 30 * DAY, "another session's row says nothing");
  assert.equal(registry.expiryOf("sid-1", "sid-1"), START + 365 * DAY);
  assert.equal(registry.expiryOf("sid-1", "another"), undefined);
});

test("an address that could not be read is shown as unknown, not as the last one seen", async (t) => {
  const { registry } = await setup(t);
  const user = account();
  seen(registry, session(), user, true, { address: home });
  seen(registry, session(), user, false, { address: { resolved: false, peer: "10.0.0.1" } });
  const [listed] = registry.list(user.id, [user], { playing: new Set() });
  assert.equal(listed!.address, null);
  assert.equal(listed!.home, null);
});

test("an address inside an added home range shows as home", async (t) => {
  let ranges: readonly string[] = ["100.101.0.0/16"];
  const { registry } = await setup(t, () => ranges);
  const user = account();
  seen(registry, session(), user, true, { address: { resolved: true, address: "100.101.42.9" } });

  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.home, true);
  ranges = [];
  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.home, false);
});

test("the device key rides along on renewal and rotation, and a token from before it uses its sid", () => {
  const legacy = readSession("s", createSession("s", "u", Date.now() + DAY, "old-sid"));
  assert.equal(legacy!.device, "old-sid");
  const cookie = rotatedSessionCookie("s2", legacy!, false);
  const token = cookie.slice(`${SESSION_COOKIE}=`.length).split(";")[0]!;
  const rotated = readSession("s2", token)!;
  assert.notEqual(rotated.sid, "old-sid");
  assert.equal(rotated.device, "old-sid");
  const fresh = readSession("s", createSession("s", "u", Date.now() + DAY, "x"))!;
  assert.equal(fresh.device, "x");
});

test("a device name header is percent-decoded and cleaned", () => {
  assert.equal(readDeviceNameHeader(encodeURIComponent("Televize v obýváku")), "Televize v obýváku");
  assert.equal(readDeviceNameHeader(encodeURIComponent("A‮evil")), "Aevil");
  assert.equal(readDeviceNameHeader("%E0%A4%A"), null);
  assert.equal(readDeviceNameHeader(undefined), null);
});

test("TV observations survive restart without extending activity or following a profile switch", async (t) => {
  const { registry, settle, reopen, clock } = await setup(t);
  const first = account();
  const next = account({ id: "another", secret: "next" });
  const info = session({ device: "tv" });
  seen(registry, info, first, true);
  const channel = registry.openReportChannel(info, first)!;
  clock.value += 600_000;
  const report = {
    model: "TV", sdk: 30, installed: "1.0.0", target: null, phase: "off", check: "unknown",
    attemptedAt: null, checkedAt: null, failure: null, installPermission: "unknown", reportedAt: clock.value,
  } as const;
  assert.ok(registry.reportUpdate(info, first, channel, 1, report));
  await settle();
  const restored = new DeviceRegistry({ now: () => clock.value, homeNetworks: () => [] });
  await restored.attachDatabase(await reopen());
  const context = { playing: new Set<string>() };
  const row = restored.list(first.id, [first], context)[0]!;
  assert.equal(row.active, false);
  assert.deepEqual(row.tvUpdate, report);
  restored.adopt("tv", { ...info, sid: "new", userId: next.id, secret: next.secret });
  assert.equal(restored.list(next.id, [next], context)[0]!.tvUpdate, undefined);
  assert.equal(restored.reportUpdate(info, first, channel, 2, report), false);
});

test("a TV update request survives restart, is retried until confirmed and follows the report outcome", async (t) => {
  const { registry, settle, reopen, clock } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  seen(registry, info, user, true);
  const row = registry.list(user.id, [user], { playing: new Set() })[0]!;
  const asked = await registry.requestUpdate(user.id, row.id, [user], user.id);
  assert.equal(asked?.created, true);
  assert.equal(asked?.request.state, "requested");

  await settle();
  const restored = new DeviceRegistry({ now: () => clock.value, homeNetworks: () => [] });
  await restored.attachDatabase(await reopen());
  assert.equal(restored.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest?.state, "requested");

  clock.value += 60_000;
  const delivered = await restored.claimUpdateRequest(info, user);
  assert.equal(delivered?.state, "delivered");
  const retried = await restored.claimUpdateRequest(info, user);
  assert.equal(retried?.id, delivered!.id, "a lost response can collect the same command again");
  assert.equal(retried?.state, "delivered");
  const channel = restored.openReportChannel(info, user)!;
  assert.ok(restored.reportUpdate(info, user, channel, 1, {
    model: "TV", sdk: 31, installed: "0.7.292", target: "0.7.293", installPermission: "allowed",
    check: "ok", phase: "ready", failure: null, checkedAt: clock.value, attemptedAt: clock.value,
    reportedAt: clock.value, requestId: delivered!.id,
  }));
  const completed = restored.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest!;
  assert.equal(completed.state, "completed");
  assert.equal(completed.outcome, "staged");
  assert.equal(completed.acknowledgedAt, clock.value);
  assert.equal(completed.finishedAt, clock.value);
  assert.equal(await restored.claimUpdateRequest(info, user), undefined);
});

test("a TV update request waits for 24 hours and an acknowledgement keeps its one-hour window", async (t) => {
  const { registry, clock, settle } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  seen(registry, info, user, true);
  const row = registry.list(user.id, [user], { playing: new Set() })[0]!;
  const asked = await registry.requestUpdate(user.id, row.id, [user], user.id);
  assert.ok(asked);
  assert.equal(asked.request.expiresAt - asked.request.requestedAt, DAY);
  await settle();

  clock.value += 23 * 60 * 60_000;
  const delivered = await registry.claimUpdateRequest(info, user);
  assert.equal(delivered?.state, "delivered");
  const channel = registry.openReportChannel(info, user)!;
  assert.ok(registry.reportUpdate(info, user, channel, 1, {
    model: "TV", sdk: 31, installed: "0.7.292", target: null, installPermission: "allowed",
    check: "checking", phase: "idle", failure: null, checkedAt: null, attemptedAt: clock.value,
    reportedAt: clock.value, requestId: delivered!.id,
  }));
  const acknowledged = registry.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest!;
  assert.equal(acknowledged.state, "acknowledged");
  assert.equal(acknowledged.expiresAt, clock.value + 60 * 60_000);

  clock.value += 60 * 60_000;
  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest?.state, "expired");
});

test("a persisted 15-minute update request from an earlier release keeps its original expiry", async (t) => {
  const { registry, database, settle, reopen, clock } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  seen(registry, info, user, true);
  const row = registry.list(user.id, [user], { playing: new Set() })[0]!;
  await settle();
  const expiresAt = clock.value + 15 * 60_000;
  const old = {
    id: "a".repeat(24), userId: user.id, sid: info.sid, secretTag: secretTag(user.secret),
    requestedBy: user.id, requestedAt: clock.value, expiresAt,
    deliveredAt: null, acknowledgedAt: null, finishedAt: null, outcome: null,
  };
  await database.run("UPDATE devices SET tv_update_request = ? WHERE id = ?", [JSON.stringify(old), row.id]);

  const restored = new DeviceRegistry({ now: () => clock.value, homeNetworks: () => [] });
  await restored.attachDatabase(await reopen());
  const view = restored.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest!;
  assert.equal(view.id, old.id);
  assert.equal(view.state, "requested");
  assert.equal(view.expiresAt, expiresAt);
  assert.equal((await restored.claimUpdateRequest(info, user))?.id, old.id);
});

test("a previous TV report cannot finish a request while the new check is still running", async (t) => {
  const { registry, clock, settle } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  seen(registry, info, user, true);
  const row = registry.list(user.id, [user], { playing: new Set() })[0]!;
  const asked = await registry.requestUpdate(user.id, row.id, [user], user.id);
  assert.ok(await registry.claimUpdateRequest(info, user));
  await settle();
  const channel = registry.openReportChannel(info, user)!;
  const snapshot = {
    model: "TV", sdk: 31, installed: "0.7.292", target: "0.7.293", installPermission: "allowed",
    check: "checking", phase: "failed", failure: "network", checkedAt: clock.value, attemptedAt: clock.value,
    reportedAt: clock.value, requestId: asked!.request.id,
  } as const;

  assert.ok(registry.reportUpdate(info, user, channel, 1, snapshot));
  const acknowledged = registry.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest!;
  assert.equal(acknowledged.state, "acknowledged");
  assert.equal(acknowledged.outcome, null);
  assert.equal(acknowledged.finishedAt, null);
  assert.equal(await registry.claimUpdateRequest(info, user), undefined, "an acknowledged command is not repeated");

  assert.ok(registry.reportUpdate(info, user, channel, 2, {
    ...snapshot, check: "ok", phase: "confirmation", failure: null, target: "0.7.293",
  }));
  const finished = registry.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest!;
  assert.equal(finished.state, "completed");
  assert.equal(finished.outcome, "staged");
});

test("a report that only moves its times is written every six hours, a change at once", async (t) => {
  const { registry, database, clock, settle, reopen } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  seen(registry, info, user, true);
  const channel = registry.openReportChannel(info, user)!;
  let sequence = 0;
  const start = clock.value;
  const report = async (minutes: number, over: object = {}) => {
    clock.value = start + minutes * 60_000;
    assert.ok(registry.reportUpdate(info, user, channel, ++sequence, {
      model: "TV", sdk: 31, installed: "0.7.292", target: null, installPermission: "allowed", check: "ok", phase: "idle",
      failure: null, checkedAt: clock.value, attemptedAt: clock.value, reportedAt: clock.value, ...over,
    }));
    await settle();
    const [row] = await database.all<{ tv_update: string }>("SELECT tv_update FROM devices");
    return (JSON.parse(row!.tv_update).reportedAt - start) / 60_000;
  };

  assert.equal(await report(0), 0);
  assert.equal(await report(30), 0);
  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.tvUpdate!.reportedAt, clock.value);
  assert.equal(await report(60, { phase: "ready", target: "0.7.293" }), 60);
  assert.equal(await report(90, { phase: "ready", target: "0.7.293" }), 60);
  assert.equal(await report(60 + 360, { phase: "ready", target: "0.7.293" }), 420);

  // A restart counts from the report on disk, not from the last one it heard.
  const restored = new DeviceRegistry({ now: () => clock.value, homeNetworks: () => [] });
  const reopened = await reopen();
  await restored.attachDatabase(reopened);
  const next = restored.openReportChannel(info, user)!;
  for (const minutes of [450, 600, 779, 780]) {
    clock.value = start + minutes * 60_000;
    assert.ok(restored.reportUpdate(info, user, next, minutes, {
      model: "TV", sdk: 31, installed: "0.7.292", target: "0.7.293", installPermission: "allowed", check: "ok", phase: "ready",
      failure: null, checkedAt: clock.value, attemptedAt: clock.value, reportedAt: clock.value,
    }));
    await restored.flush();
    const [row] = await reopened.all<{ tv_update: string }>("SELECT tv_update FROM devices");
    assert.equal((JSON.parse(row!.tv_update).reportedAt - start) / 60_000, minutes === 780 ? 780 : 420);
  }
});

test("a report the database refused is written by the next one", async (t) => {
  const { registry, database, clock, settle } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  let refuse = false;
  await registry.attachDatabase({
    get info() { return database.info; },
    get state() { return database.state; },
    run: (sql, params) => refuse ? Promise.reject(new Error("disk full")) : database.run(sql, params),
    get: (sql, params) => database.get(sql, params),
    all: (sql, params) => database.all(sql, params),
    batch: (statements) => database.batch(statements),
    close: () => database.close(),
  });
  seen(registry, info, user, true);
  const channel = registry.openReportChannel(info, user)!;
  await settle();
  const report = async (sequence: number) => {
    clock.value += 30 * 60_000;
    assert.ok(registry.reportUpdate(info, user, channel, sequence, {
      model: "TV", sdk: 31, installed: "0.7.292", target: "0.7.293", installPermission: "allowed", check: "ok", phase: "ready",
      failure: null, checkedAt: clock.value, attemptedAt: clock.value, reportedAt: clock.value,
    }));
    await settle();
    const [row] = await database.all<{ tv_update: string | null }>("SELECT tv_update FROM devices");
    return row!.tv_update && JSON.parse(row!.tv_update).phase;
  };

  refuse = true;
  assert.equal(await report(1), null);
  refuse = false;
  assert.equal(await report(2), "ready");
});

test("a malformed stored update request cannot become a permanent command", async (t) => {
  const { registry, database, settle, reopen, clock } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  seen(registry, info, user, true);
  const row = registry.list(user.id, [user], { playing: new Set() })[0]!;
  await settle();
  const malformed = (expiresAt: string) => `{"id":"${"a".repeat(24)}","userId":${JSON.stringify(user.id)},`
    + `"sid":${JSON.stringify(info.sid)},"secretTag":"tag","requestedBy":${JSON.stringify(user.id)},`
    + `"requestedAt":${clock.value},"expiresAt":${expiresAt},"deliveredAt":null,"acknowledgedAt":null,`
    + `"finishedAt":null,"outcome":null}`;
  for (const expiresAt of ["1e309", String(Number.MAX_SAFE_INTEGER)]) {
    await database.run("UPDATE devices SET tv_update_request = ? WHERE id = ?", [malformed(expiresAt), row.id]);
    const restored = new DeviceRegistry({ now: () => clock.value, homeNetworks: () => [] });
    await restored.attachDatabase(await reopen());
    assert.equal(restored.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest, undefined);
  }

  const restored = new DeviceRegistry({ now: () => clock.value, homeNetworks: () => [] });
  await restored.attachDatabase(await reopen());
  assert.equal((await restored.requestUpdate(user.id, row.id, [user], user.id))?.created, true);
});

test("remote updates reject reported Android TV versions older than 0.7.288", async (t) => {
  const { registry, clock } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  seen(registry, info, user, true);
  const row = registry.list(user.id, [user], { playing: new Set() })[0]!;
  const channel = registry.openReportChannel(info, user)!;
  const report = {
    model: "TV", sdk: 31, installed: "0.7.287", target: null, installPermission: "allowed",
    check: "ok", phase: "idle", failure: null, checkedAt: clock.value, attemptedAt: clock.value,
    reportedAt: clock.value,
  } as const;
  assert.ok(registry.reportUpdate(info, user, channel, 1, report));
  await assert.rejects(registry.requestUpdate(user.id, row.id, [user], user.id), (error: unknown) => {
    assert.ok(error instanceof AppError);
    assert.equal(error.messageKey, "err.tvUpdateUnsupported");
    assert.equal(error.status, 409);
    return true;
  });
  assert.equal(registry.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest, undefined);

  assert.ok(registry.reportUpdate(info, user, channel, 2, { ...report, installed: "0.7.288", reportedAt: clock.value }));
  assert.equal((await registry.requestUpdate(user.id, row.id, [user], user.id))?.created, true);
});

test("a late report cannot revive an expired unconfirmed request", async (t) => {
  const { registry, clock } = await setup(t);
  const user = account();
  const info = session({ device: "tv" });
  seen(registry, info, user, true);
  const row = registry.list(user.id, [user], { playing: new Set() })[0]!;
  const asked = await registry.requestUpdate(user.id, row.id, [user], user.id);
  await registry.claimUpdateRequest(info, user);
  clock.value += DAY + 1;
  assert.equal(await registry.claimUpdateRequest(info, user), undefined);
  const channel = registry.openReportChannel(info, user)!;
  assert.ok(registry.reportUpdate(info, user, channel, 1, {
    model: "TV", sdk: 31, installed: "0.7.292", target: null, installPermission: "allowed",
    check: "ok", phase: "idle", failure: null, checkedAt: clock.value, attemptedAt: clock.value,
    reportedAt: clock.value, requestId: asked!.request.id,
  }));

  const expired = registry.list(user.id, [user], { playing: new Set() })[0]!.tvUpdateRequest!;
  assert.equal(expired.state, "expired");
  assert.equal(expired.acknowledgedAt, null);
  assert.equal(expired.finishedAt, null);
  assert.equal((await registry.requestUpdate(user.id, row.id, [user], user.id))?.created, true);
});

test("a session or owner change invalidates a queued TV update request", async (t) => {
  const { registry, clock } = await setup(t);
  const first = account();
  const next = account({ id: "another", secret: "next" });
  const info = session({ device: "tv" });
  seen(registry, info, first, true);
  const row = registry.list(first.id, [first], { playing: new Set() })[0]!;
  await registry.requestUpdate(first.id, row.id, [first], first.id);
  clock.value += 60_000;
  registry.adopt("tv", { ...info, sid: "sid-2", secret: "rotated" });
  const rotated = { ...first, secret: "rotated" };
  assert.equal(registry.list(first.id, [rotated], { playing: new Set() })[0]!.tvUpdateRequest, undefined);
  await registry.requestUpdate(first.id, row.id, [rotated], first.id);
  registry.observe({
    info: session({ userId: next.id, device: "tv", sid: "sid-3" }), user: next, identify: true,
    address: () => home,
  });
  assert.equal(registry.list(next.id, [next], { playing: new Set() })[0]!.tvUpdateRequest, undefined);
});
