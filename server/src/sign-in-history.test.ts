import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test, { type TestContext } from "node:test";
import type { ClientAddress } from "./client-address.js";
import {
  cleanDeviceName,
  decodeSignInCursor,
  deviceDescription,
  SIGN_IN_OUTCOMES,
  SignInHistory,
  type SignInOutcome,
  type SignInRecordInput,
} from "./sign-in-history.js";
import { sourceGroup } from "./sign-in-source-group.js";
import { openAppDatabase, type AppDatabase } from "./storage/app-database.js";
import { MIGRATIONS } from "./storage/migrations.js";

const NOW = Date.parse("2026-11-30T12:34:56.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CHROME_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36";
const FIREFOX_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0";
const SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";

const address = (value: string): ClientAddress => ({ resolved: true, address: value });

interface Fixture {
  database: AppDatabase;
  history: SignInHistory;
  now: { value: number };
  batchCalls(): number;
}

async function fixture(t: TestContext, options: { attemptCap?: number; capCheckEvery?: number } = {}): Promise<Fixture> {
  const dir = mkdtempSync(path.join(tmpdir(), "sign-in-history-"));
  const raw = await openAppDatabase({ dataDir: dir });
  let batches = 0;
  const database = new Proxy(raw, {
    get(target, property) {
      if (property === "batch") {
        return (...args: Parameters<AppDatabase["batch"]>) => {
          batches += 1;
          return target.batch(...args);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const now = { value: NOW };
  let sequence = 0;
  const history = new SignInHistory({
    now: () => now.value,
    newId: () => `evt_${String(++sequence).padStart(6, "0")}`,
    ...options,
  });
  history.attachDatabase(database);
  t.after(async () => {
    await raw.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { database: raw, history, now, batchCalls: () => batches };
}

const success = (
  source: string,
  userId = "usr_00000001",
  userAgent = CHROME_WINDOWS,
): SignInRecordInput => ({
  outcome: "success",
  address: address(source),
  userId,
  userAgent,
});

const pageItems = async (history: SignInHistory) =>
  (await history.page({ hours: 24 * 365, limit: 100 })).items;

test("each outcome writes its detail and hourly increment in one batch", async (t) => {
  const { database, history, batchCalls } = await fixture(t);
  for (const outcome of SIGN_IN_OUTCOMES) {
    const before = batchCalls();
    const id = await history.record({
      outcome,
      address: address("203.0.113.8"),
      typedName: outcome === "password_failed" ? "alice" : undefined,
      userId: outcome === "password_failed" || outcome === "success" ? "usr_00000001" : undefined,
      userAgent: CHROME_WINDOWS,
    });
    if (outcome === "throttled" || outcome === "challenge_expired") assert.equal(id, undefined, outcome);
    else assert.ok(id, outcome);
    assert.equal(batchCalls(), before + 1, `${outcome} used more than one batch`);
  }
  const rows = await database.all<{ outcome: string; count: number }>(
    "SELECT outcome, count FROM sign_in_hourly ORDER BY outcome",
  );
  assert.equal(rows.length, SIGN_IN_OUTCOMES.length);
  assert.ok(rows.every((row) => row.count === 1));
});

test("prepare and commitWith write the same rows as record", async (t) => {
  const preparedFixture = await fixture(t);
  const recordedFixture = await fixture(t);
  const input: SignInRecordInput = {
    outcome: "success",
    address: address("203.0.113.6"),
    userId: "usr_00000001",
    userAgent: CHROME_WINDOWS,
  };
  const prepared = preparedFixture.history.prepare(input);
  assert.ok(prepared.id);
  assert.equal(await preparedFixture.database.get("SELECT 1 FROM sign_in_attempts"), undefined);
  await preparedFixture.database.batch(prepared.statements);
  preparedFixture.history.commitWith(prepared);
  assert.equal(await recordedFixture.history.record(input), prepared.id);

  for (const table of ["sign_in_attempts", "sign_in_hourly", "sign_in_seen"]) {
    assert.deepEqual(
      await preparedFixture.database.all(`SELECT * FROM ${table} ORDER BY 1`),
      await recordedFixture.database.all(`SELECT * FROM ${table} ORDER BY 1`),
      table,
    );
  }
});

test("prepare uses a fixed event id and time when an issuance supplies them", async (t) => {
  const { database, history } = await fixture(t);
  const at = NOW - 5 * DAY;
  const prepared = history.prepare({
    outcome: "success",
    address: address("203.0.113.7"),
    userId: "usr_00000001",
    device: "Recorded device",
  }, { id: "issuance-fixed", at });

  assert.equal(prepared.id, "issuance-fixed");
  await database.batch(prepared.statements);
  history.commitWith(prepared);
  assert.deepEqual(
    await database.get("SELECT id, at, device FROM sign_in_attempts"),
    { id: "issuance-fixed", at, device: "Recorded device" },
  );
});

test("prepare leaves count-only attempts without an id", async (t) => {
  const { database, history } = await fixture(t);
  const prepared = history.prepare({
    outcome: "password_failed",
    address: { resolved: false, peer: "untrusted-proxy" },
    typedName: "alice",
  });
  assert.equal(prepared.id, undefined);
  assert.equal(prepared.statements.length, 1);
  await database.batch(prepared.statements);
  history.commitWith(prepared);
  assert.deepEqual(await database.get("SELECT outcome, count FROM sign_in_hourly"), { outcome: "unresolved", count: 1 });
  assert.equal(await database.get("SELECT 1 FROM sign_in_attempts"), undefined);
});

test("an unresolved source writes only the anonymous hourly total", async (t) => {
  const { database, history } = await fixture(t);
  const id = await history.record({
    outcome: "password_failed",
    address: { resolved: false, peer: "untrusted-proxy" },
    typedName: "alice",
  });
  assert.equal(id, undefined);
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts"))?.count, 0);
  assert.deepEqual(
    await database.get("SELECT outcome, count FROM sign_in_hourly"),
    { outcome: "unresolved", count: 1 },
  );
});

test("typed names are bounded, and device descriptions never expose versions", () => {
  assert.equal(deviceDescription(CHROME_WINDOWS), "Chrome · Windows");
  assert.equal(deviceDescription("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1"), "Safari · iOS");
  assert.equal(deviceDescription("Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0"), "Firefox · Linux");
  assert.equal(deviceDescription("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0"), "Edge · macOS");
  assert.equal(deviceDescription("Mozilla/5.0 AppleWebKit/537.36 Chrome/140.0.0.0 Electron/40.0.0 Safari/537.36"), "Desktop app");
  assert.equal(deviceDescription("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Electron/40.0.0 Safari/537.36"), "Desktop app · macOS");
  assert.equal(deviceDescription("okhttp/5.5.1"), "Android TV app");
  assert.equal(deviceDescription("StremioOfflineAppleTV/0.9.15"), "Apple TV app");
  assert.equal(deviceDescription("StremioOfflinePhone/0.9.18"), "iPhone app");
  assert.equal(deviceDescription("StremioOfflinePad/0.9.18"), "iPad app");
  assert.equal(deviceDescription("StremioOfflineMac/0.9.18"), "Mac app");
  assert.equal(deviceDescription("StremioOfflineMacServer/0.9.18"), "Mac app");
  assert.equal(deviceDescription("okhttp/5.5.1 StremioOfflinePhone/0.9.18"), "iPhone app");
  assert.equal(deviceDescription("Mozilla/5.0 Chrome/140.0.0.0 Electron/40.0.0 Safari/537.36 StremioOfflinePad/0.9.18"), "iPad app");
  assert.equal(deviceDescription("Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36 StremioOfflineMac/0.9.18"), "Mac app");
  assert.equal(deviceDescription("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1 StremioOfflinePhone/0.9.18"), "iPhone app");
  assert.equal(deviceDescription("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 StremioOfflinePad/0.9.18"), "iPad app");
  assert.equal(deviceDescription("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMac/0.9.18"), "Mac app");
  assert.equal(deviceDescription("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMacServer/0.9.18"), "Mac app");
  assert.equal(deviceDescription(undefined), "Unknown");
  const started = performance.now();
  assert.equal(deviceDescription("a".repeat(10_000)), "Unknown");
  assert.ok(performance.now() - started < 250);
});

test("typed names drop control characters and truncate to 64 UTF-16 units", async (t) => {
  const { history, database } = await fixture(t);
  await history.record({
    outcome: "password_failed",
    address: address("203.0.113.9"),
    typedName: `\u0000 ${"a".repeat(20)}\u009f${"b".repeat(100)}\u007f`,
  });
  const row = await database.get<{ typed_name: string }>("SELECT typed_name FROM sign_in_attempts");
  assert.equal(row?.typed_name, ` ${"a".repeat(20)}${("b".repeat(100))}`.trim().slice(0, 64));
  assert.equal(row?.typed_name?.length, 64);
});

test("device names are cleaned, bounded by code point and stored beside the derived device", async (t) => {
  assert.equal(cleanDeviceName(undefined), null);
  assert.equal(cleanDeviceName(null), null);
  assert.equal(cleanDeviceName(42), null);
  assert.equal(cleanDeviceName(" \u0000 Living \n\t room\u202e TV \u007f "), "Living room TV");
  assert.equal(cleanDeviceName(`${"a".repeat(39)}😀b`), `${"a".repeat(39)}😀`);

  const { history, database } = await fixture(t);
  await history.record({
    ...success("203.0.113.9"),
    deviceName: `  Living \t room ${"x".repeat(50)}  `,
  });
  assert.deepEqual(
    await database.get("SELECT device, device_name FROM sign_in_attempts"),
    { device: "Chrome · Windows", device_name: `Living room ${"x".repeat(28)}` },
  );
  assert.deepEqual(
    {
      device: (await pageItems(history))[0]?.device,
      deviceName: (await pageItems(history))[0]?.deviceName,
    },
    { device: "Chrome · Windows", deviceName: `Living room ${"x".repeat(28)}` },
  );
});

test("seen flags cover first, address, device and aged-out successes", async (t) => {
  const { history, now } = await fixture(t);
  await history.record({ ...success("203.0.113.10"), deviceName: "Living room TV" });
  await history.record({ ...success("203.0.113.11"), deviceName: "Work laptop" });
  await history.record({ ...success("203.0.113.11", "usr_00000001", FIREFOX_WINDOWS), deviceName: "Work laptop" });
  const items = await pageItems(history);
  assert.deepEqual(items.map(({ newAddress, newDevice }) => [newAddress, newDevice]), [
    [false, true],
    [true, false],
    [false, false],
  ]);

  now.value += 31 * DAY;
  await history.record(success("203.0.113.12", "usr_00000001", SAFARI_MAC));
  const aged = (await pageItems(history))[0];
  assert.equal(aged?.newAddress, false);
  assert.equal(aged?.newDevice, false);
});

test("an old database gains device_name and existing rows read it as null", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sign-in-history-migration-"));
  const old = await openAppDatabase({
    dataDir: dir,
    migrations: MIGRATIONS.filter(({ version }) => version <= 23),
  });
  await old.run(
    "INSERT INTO sign_in_attempts (id, at, outcome, source, source_group, device) VALUES ('old', ?, 'success', '203.0.113.90', '203.0.113.90', 'Unknown')",
    [NOW],
  );
  await old.close();

  const database = await openAppDatabase({ dataDir: dir });
  const history = new SignInHistory({ now: () => NOW });
  history.attachDatabase(database);
  t.after(async () => {
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const [item] = await pageItems(history);
  assert.equal(item?.id, "old");
  assert.equal(item?.deviceName, null);
  assert.deepEqual(await database.get("SELECT device_name FROM sign_in_attempts WHERE id = 'old'"), { device_name: null });
});

test("the 257th distinct address evicts the least recently seen and returning is new", async (t) => {
  const { history, database, now } = await fixture(t);
  const sources = Array.from({ length: 257 }, (_value, index) => `10.${index >> 12}.${(index >> 4) & 255}.${(index & 15) + 1}`);
  for (const source of sources) {
    await history.record(success(source));
    now.value += 1;
  }
  assert.equal(
    (await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_seen WHERE user_id = 'usr_00000001' AND kind = 'address'"))?.count,
    256,
  );
  assert.equal(
    (await database.get("SELECT value FROM sign_in_seen WHERE user_id = 'usr_00000001' AND kind = 'address' AND value = ?", [sources[0]!])),
    undefined,
  );
  await history.record(success(sources[0]!));
  assert.equal((await pageItems(history))[0]?.newAddress, true);
});

test("retention removes old attempts, hourly rows and seen values", async (t) => {
  const { history, database, now } = await fixture(t);
  const old = now.value - 31 * DAY;
  const oldHourly = now.value - 91 * DAY;
  await database.batch([
    {
      sql: "INSERT INTO sign_in_attempts (id, at, outcome, source, source_group, device) VALUES ('old', ?, 'success', '203.0.113.20', '203.0.113.20', 'Unknown')",
      params: [old],
    },
    {
      sql: "INSERT INTO sign_in_attempts (id, at, outcome, source, source_group, device) VALUES ('new', ?, 'success', '203.0.113.21', '203.0.113.21', 'Unknown')",
      params: [now.value],
    },
    { sql: "INSERT INTO sign_in_hourly (hour, outcome, count) VALUES (?, 'success', 1)", params: [Math.floor(oldHourly / HOUR)] },
    { sql: "INSERT INTO sign_in_hourly (hour, outcome, count) VALUES (?, 'success', 1)", params: [Math.floor(now.value / HOUR)] },
    {
      sql: "INSERT INTO sign_in_seen (user_id, kind, value, first_seen, last_seen) VALUES ('usr_1', 'address', 'old', ?, ?)",
      params: [old, old],
    },
    {
      sql: "INSERT INTO sign_in_seen (user_id, kind, value, first_seen, last_seen) VALUES ('usr_1', 'address', 'new', ?, ?)",
      params: [now.value, now.value],
    },
  ]);
  await history.prune();
  assert.deepEqual(await database.all("SELECT id FROM sign_in_attempts ORDER BY id"), [{ id: "new" }]);
  assert.deepEqual(await database.all("SELECT hour FROM sign_in_hourly"), [{ hour: Math.floor(now.value / HOUR) }]);
  assert.deepEqual(await database.all("SELECT value FROM sign_in_seen"), [{ value: "new" }]);
});

test("retention keeps at most 50,000 attempts and removes the oldest", async (t) => {
  const { history, database, now } = await fixture(t);
  await database.run(
    `WITH RECURSIVE sequence(value) AS (
       SELECT 1
       UNION ALL
       SELECT value + 1 FROM sequence WHERE value < 50001
     )
     INSERT INTO sign_in_attempts (id, at, outcome, source, source_group, device)
     SELECT printf('bulk_%05d', value), ?, 'password_failed', '203.0.113.30', '203.0.113.30', 'Unknown'
     FROM sequence`,
    [now.value],
  );
  await history.prune();
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts"))?.count, 50_000);
  assert.equal(await database.get("SELECT id FROM sign_in_attempts WHERE id = 'bulk_00001'"), undefined);
  assert.ok(await database.get("SELECT id FROM sign_in_attempts WHERE id = 'bulk_00002'"));
});

test("page cursors are stable across equal timestamps and filters apply", async (t) => {
  const { history } = await fixture(t);
  const outcomes: SignInOutcome[] = ["password_failed", "factor_failed", "success", "throttled"];
  for (const [index, outcome] of outcomes.entries()) {
    await history.record({
      outcome,
      address: address(index < 2 ? "2001:db8::1" : "2001:db8::2"),
      userId: outcome === "success" ? "usr_00000001" : undefined,
      userAgent: CHROME_WINDOWS,
    });
  }
  const first = await history.page({
    hours: 24,
    limit: 1,
    source: "2001:db8::1",
    usernameOf: (id) => id === "usr_00000001" ? "alice" : undefined,
  });
  assert.equal(first.items.length, 1);
  assert.ok(first.next);
  const second = await history.page({
    hours: 24,
    limit: 1,
    source: "2001:db8::1",
    before: decodeSignInCursor(first.next),
  });
  assert.deepEqual(
    [...first.items, ...second.items].map((item) => item.id).sort(),
    ["evt_000001", "evt_000002"],
  );
  assert.equal(first.items[0]?.account, null);
  const success = await history.page({ hours: 24, outcome: "success" });
  assert.equal(success.items.length, 1);
  assert.deepEqual(success.items[0]?.account, null, "an account name is only present when the route supplies the current lookup");
  const one = await history.page({ hours: 24, limit: 1 });
  assert.equal(one.items.length, 1);
  assert.ok(one.next);
  const max = await history.page({ hours: 24, limit: 100 });
  assert.equal(max.items.length, 3, "the throttled refusal is counted, not stored");
  assert.equal(max.next, undefined);
});

test("summary totals all outcomes and orders top sources by failures then recency", async (t) => {
  const { history, now } = await fixture(t);
  await history.record({ outcome: "password_failed", address: address("203.0.113.41"), userAgent: CHROME_WINDOWS });
  now.value += 1;
  await history.record({ outcome: "factor_failed", address: address("203.0.113.42"), userAgent: CHROME_WINDOWS });
  now.value += 1;
  await history.record({ outcome: "password_failed", address: address("203.0.113.42"), userAgent: CHROME_WINDOWS });
  now.value += 1;
  await history.record({ outcome: "success", address: address("203.0.113.41"), userId: "usr_00000001", userAgent: CHROME_WINDOWS });
  now.value += 1;
  await history.record({ outcome: "password_failed", address: { resolved: false, peer: "proxy" }, userAgent: CHROME_WINDOWS });

  const result = await history.summary({ from: NOW - HOUR, to: now.value });
  assert.equal(result.totals.password_failed, 2);
  assert.equal(result.totals.factor_failed, 1);
  assert.equal(result.totals.success, 1);
  assert.equal(result.totals.unresolved, 1);
  assert.equal(result.totals.factor_required, 0);
  assert.deepEqual(result.topSources, [
    { source: "203.0.113.42", failures: 2, lastAt: NOW + 2 },
    { source: "203.0.113.41", failures: 1, lastAt: NOW },
  ]);
});

test("a detached history is unavailable, records nothing and leaves the database empty", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "sign-in-history-detached-"));
  const database = await openAppDatabase({ dataDir: dir });
  t.after(async () => {
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const history = new SignInHistory({ now: () => NOW });
  assert.equal(history.available, false);
  assert.equal(await history.record(success("203.0.113.50")), undefined);
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts"))?.count, 0);
  assert.deepEqual(await history.page({ hours: 1 }), { items: [] });
});

test("refusals only increment the hourly total and store no detail row", async (t) => {
  const { history, database, now } = await fixture(t);
  for (const outcome of ["throttled", "challenge_expired", "throttled"] as const) {
    assert.equal(await history.record({ outcome, address: address("203.0.113.40"), typedName: "x", userAgent: CHROME_WINDOWS }), undefined);
  }
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts"))?.count, 0);
  const summary = await history.summary({ from: now.value - 3_600_000, to: now.value });
  assert.equal(summary.totals.throttled, 2);
  assert.equal(summary.totals.challenge_expired, 1);
  assert.equal(summary.totals.unresolved, 0);
});

test("concurrent first successes judge new addresses against each other atomically", async (t) => {
  const { database, history } = await fixture(t);
  const ids = await Promise.all(["203.0.113.50", "203.0.113.51"].map((source) => history.record({
    outcome: "success", address: address(source), userId: "usr_00000009", userAgent: CHROME_WINDOWS,
  })));
  assert.ok(ids.every(Boolean));
  const rows = await database.all<{ new_address: number; new_device: number }>(
    "SELECT new_address, new_device FROM sign_in_attempts WHERE user_id = 'usr_00000009'",
  );
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((row) => row.new_address === 1).length, 1, "exactly one of the two is the new address");
  assert.ok(rows.every((row) => row.new_device === 0), "the shared device is never new");
  const hourly = await database.get<{ count: number }>("SELECT count FROM sign_in_hourly WHERE outcome = 'success'");
  assert.equal(hourly?.count, 2);
});

test("an unresolved address is counted only as unresolved, refusals included", async (t) => {
  const { database, history, now } = await fixture(t);
  for (const outcome of ["throttled", "challenge_expired"] as const) {
    assert.equal(await history.record({ outcome, address: address("203.0.113.60"), userAgent: CHROME_WINDOWS }), undefined);
    assert.equal(await history.record({ outcome, address: { resolved: false, peer: "127.0.0.1" }, userAgent: CHROME_WINDOWS }), undefined);
  }
  const summary = await history.summary({ from: now.value - 3_600_000, to: now.value });
  assert.equal(summary.totals.unresolved, 2);
  assert.equal(summary.totals.throttled, 1);
  assert.equal(summary.totals.challenge_expired, 1);
  assert.equal((await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts"))?.count, 0);
});

const CHROME_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.7339.122 Mobile/15E148 Safari/604.1";
const FIREFOX_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/145.0 Mobile/15E148 Safari/605.1.15";
const SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

test("Chrome and Firefox on iOS are told apart from Safari", () => {
  assert.equal(deviceDescription(CHROME_IPHONE), "Chrome · iOS");
  assert.equal(deviceDescription(FIREFOX_IPHONE), "Firefox · iOS");
  assert.equal(deviceDescription(SAFARI_IPHONE), "Safari · iOS");
});

test("switching from Chrome to Firefox on an iPhone at the same address is a new device", async (t) => {
  const { history, now } = await fixture(t);
  await history.record({ outcome: "success", address: address("203.0.113.70"), userId: "usr_00000010", userAgent: CHROME_IPHONE });
  now.value += 1;
  await history.record({ outcome: "success", address: address("203.0.113.70"), userId: "usr_00000010", userAgent: FIREFOX_IPHONE });
  const page = await history.page({ hours: 24, outcome: "success" });
  const [second, first] = page.items;
  assert.equal(first?.device, "Chrome · iOS");
  assert.equal(second?.device, "Firefox · iOS");
  assert.equal(second?.newDevice, true);
  assert.equal(second?.newAddress, false);
});

test("typed names lose invisible formatting characters", async (t) => {
  const { history } = await fixture(t);
  await history.record({
    outcome: "password_failed", address: address("203.0.113.80"),
    typedName: "‮evil​na me﻿", userAgent: CHROME_WINDOWS,
  });
  const [item] = (await history.page({ hours: 24 })).items;
  assert.equal(item?.typedName, "evilname");
});

test("source groups are one IPv4 address or one IPv6 /48", () => {
  assert.equal(sourceGroup("203.0.113.9"), "203.0.113.9");
  assert.equal(sourceGroup("2001:db8:7:ff00::1"), "2001:db8:7::/48");
  assert.equal(sourceGroup("2001:db8::1"), "2001:db8:0::/48");
  assert.equal(sourceGroup("::1"), "0:0:0::/48");
  assert.equal(sourceGroup("2001:db8:7:1:2:3:4:5"), "2001:db8:7::/48");
});

test("a flood across one IPv6 /48 is trimmed at write time without erasing other sources", async (t) => {
  const { history, database } = await fixture(t, { attemptCap: 100, capCheckEvery: 10 });
  await history.record({ outcome: "password_failed", address: address("198.51.100.5"), typedName: "genuine-admin-typo", userAgent: CHROME_WINDOWS });
  for (let index = 0; index < 400; index += 1) {
    await history.record({
      outcome: "password_failed",
      address: address(`2001:db8:7:${(index % 256).toString(16)}00::${(index + 1).toString(16)}`),
      typedName: "flood",
      userAgent: CHROME_WINDOWS,
    });
  }
  const total = await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts");
  assert.ok((total?.count ?? 0) <= 100 + 10, `rows: ${total?.count}`);
  assert.ok(await database.get("SELECT id FROM sign_in_attempts WHERE typed_name = 'genuine-admin-typo'"), "the genuine failure survives");
});

test("the write-time cap bounds the table between maintenance passes", async (t) => {
  const { history, database } = await fixture(t, { attemptCap: 50, capCheckEvery: 10 });
  for (let index = 0; index < 300; index += 1) {
    await history.record({ outcome: "password_failed", address: address(`2001:db8:9::${(index + 1).toString(16)}`), userAgent: CHROME_WINDOWS });
    const total = await database.get<{ count: number }>("SELECT COUNT(*) AS count FROM sign_in_attempts");
    assert.ok((total?.count ?? 0) <= 50 + 10, `rows after ${index + 1} writes: ${total?.count}`);
  }
});

test("a failed cap check preserves the committed audit reference", async (t) => {
  const { database, history } = await fixture(t, { capCheckEvery: 1 });
  t.mock.method(history, "enforceCap", async () => { throw new Error("cap check failed"); });
  const id = await history.record(success("203.0.113.8"));
  assert.ok(id);
  assert.deepEqual(await database.get("SELECT id FROM sign_in_attempts"), { id });
});
