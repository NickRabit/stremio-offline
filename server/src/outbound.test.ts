import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AppError } from "./errors.js";
import { OfflineError } from "./connectivity.js";
import { flushLog, initLogger } from "./logger.js";
import {
  GuardRejection,
  OutboundError,
  OutboundGuard,
  configFromEnv,
  guardedMetadataBody,
  metadataConfigFromEnv,
  metadataOutbound,
  retryAfterMs,
  raceAbort,
} from "./outbound.js";
import { safeFetch, setDnsLookup, setFetchTransport } from "./security.js";
import { readLimitedBody, ResponseTooLargeError } from "./response-body.js";

process.env.LOG_STDOUT = "0";
await initLogger(await mkdtemp(path.join(os.tmpdir(), "stremio-outbound-")));

const config = (overrides: Partial<ReturnType<typeof configFromEnv>> = {}) => ({
  enabled: true, maxConcurrent: 2, minIntervalMs: 0, maxQueue: 4,
  failureThreshold: 3, cooldownMs: 30_000, maxCooldownMs: 120_000, countTimeoutsAsFailure: true, ...overrides,
});

/** Guard driven by a clock the test moves by hand, so no case has to wait in real time. */
function harness(overrides: Partial<ReturnType<typeof configFromEnv>> = {}) {
  let now = 1_000_000;
  const guard = new OutboundGuard(config(overrides), () => now, async () => undefined);
  return { guard, advance: (ms: number) => { now += ms; } };
}

const reply = (status: number, headers: Record<string, string> = {}) =>
  async () => new Response("{}", { status, headers });
const jsonReply = (value: unknown = {}) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const boom = async (): Promise<Response> => { throw new Error("connection refused"); };
/** What AbortSignal.timeout produces -- our own deadline, not the host's trouble. */
const ownTimeout = async (): Promise<Response> => {
  throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
};

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function blockedBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let cancelled = false;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(next) {
      controller = next;
      next.enqueue(Uint8Array.of(1));
    },
    cancel() {
      cancelled = true;
      return new Promise<void>(() => undefined);
    },
  }), { headers: { "content-type": "image/png" } });
  return {
    response,
    close() {
      if (closed) return;
      closed = true;
      controller.close();
    },
    cancelled: () => cancelled,
  };
}

test("failures below the threshold keep the host in service", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 2; attempt += 1) await assert.rejects(guard.run("addon.test", boom));
  await assert.rejects(guard.run("addon.test", boom), /connection refused/);
});

test("the breaker opens after the threshold and stops calling the host", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));

  let called = false;
  await assert.rejects(
    guard.run("addon.test", async () => { called = true; return new Response("{}"); }),
    (error: unknown) => error instanceof GuardRejection && /the next attempt is in/.test(error.message),
  );
  assert.equal(called, false);
});

test("a breaker whose cooldown is over is not reported as closed to requests", async () => {
  const { guard, advance } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));
  assert.equal(guard.diagnostics()[0]?.state, "open");
  advance(60 * 60_000);
  assert.equal(guard.diagnostics()[0]?.state, "half-open");
  assert.equal(guard.diagnostics()[0]?.opensInSeconds, undefined);
});

test("a client error is an answer, not an outage", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await guard.run("addon.test", reply(404));
    assert.equal(response.status, 404);
  }
  assert.deepEqual(guard.diagnostics(), []);
});

test("server errors open the breaker", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await guard.run("addon.test", reply(503))).status, 503);
  await assert.rejects(guard.run("addon.test", reply(200)), GuardRejection);
});

test("our own timeout still takes the addon out of service", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", ownTimeout), /timeout/);
  await assert.rejects(guard.run("addon.test", reply(200)), GuardRejection);
});

test("a guard that counts only the provider's failures ignores our own timeout", async () => {
  const { guard } = harness({ countTimeoutsAsFailure: false });
  for (let attempt = 0; attempt < 5; attempt += 1) await assert.rejects(guard.run("wikidata.test", ownTimeout), /timeout/);
  assert.equal((await guard.run("wikidata.test", reply(200))).status, 200);
});

test("a plain error still opens that guard", async () => {
  const { guard } = harness({ countTimeoutsAsFailure: false });
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("wikidata.test", boom));
  await assert.rejects(guard.run("wikidata.test", reply(200)), GuardRejection);
});

test("an offline failure from run does not count towards the breaker", async () => {
  const { guard } = harness({ failureThreshold: 1 });
  await assert.rejects(guard.run("addon.test", async () => { throw new OfflineError(); }), OfflineError);
  assert.deepEqual(guard.diagnostics(), []);
});

test("an offline failure from runJson does not count towards the breaker", async () => {
  const { guard } = harness({ failureThreshold: 1 });
  await assert.rejects(guard.runJson("addon.test", async () => { throw new OfflineError(); }, {
    deadlineMs: 5_000,
    maxBytes: 1024,
  }), OfflineError);
  assert.deepEqual(guard.diagnostics(), []);
});

test("an offline failure from runBody does not count towards the breaker", async () => {
  const { guard } = harness({ failureThreshold: 1 });
  await assert.rejects(guard.runBody("addon.test", async () => { throw new OfflineError(); }, async () => null, {
    deadlineMs: 5_000,
  }), OfflineError);
  assert.deepEqual(guard.diagnostics(), []);
});

test("closing breakers after an outage returns open hosts to service", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));
  assert.equal(guard.diagnostics()[0]?.state, "open");

  guard.closeAfterOutage(0);
  assert.deepEqual(guard.diagnostics(), []);
  assert.equal((await guard.run("addon.test", reply(200))).status, 200);
});

test("a breaker opened before the outage stays open when the connection returns", async () => {
  const { guard, advance } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("dead.test", boom));
  advance(1_000);
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("outage.test", boom));
  guard.closeAfterOutage(1_000_500);
  assert.deepEqual(guard.diagnostics().map((entry) => [entry.host, entry.state]), [["dead.test", "open"]]);
});

test("a 429 still opens that guard, and Retry-After decides the pause", async () => {
  const { guard, advance } = harness({ countTimeoutsAsFailure: false });
  assert.equal((await guard.run("wikidata.test", reply(429, { "retry-after": "90" }))).status, 429);

  const [entry] = guard.diagnostics();
  assert.equal(entry.state, "open");
  assert.equal(entry.opensInSeconds, 90);

  advance(60_000);
  await assert.rejects(guard.run("wikidata.test", reply(200)), GuardRejection);
  advance(30_000);
  assert.equal((await guard.run("wikidata.test", reply(200))).status, 200);
});

test("a successful trial after the cooldown puts the host back in service", async () => {
  const { guard, advance } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));

  advance(30_000);
  assert.equal((await guard.run("addon.test", reply(200))).status, 200);
  assert.equal((await guard.run("addon.test", reply(200))).status, 200);
  assert.deepEqual(guard.diagnostics(), []);
});

test("only one request probes a half-open host", async () => {
  const { guard, advance } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));
  advance(30_000);

  let released = () => {};
  const trial = guard.run("addon.test", () => new Promise<Response>((resolve) => { released = () => resolve(new Response("{}")); }));
  await assert.rejects(guard.run("addon.test", reply(200)), (error: unknown) => error instanceof GuardRejection && /being retried/.test(error.message));
  released();
  await trial;
});

test("a failed trial doubles the cooldown", async () => {
  const { guard, advance } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));

  advance(30_000);
  await assert.rejects(guard.run("addon.test", boom));
  advance(30_000);
  await assert.rejects(guard.run("addon.test", reply(200)), GuardRejection);

  advance(30_000);
  assert.equal((await guard.run("addon.test", reply(200))).status, 200);
});

test("an interactive call is admitted while the breaker is open, and its success closes it", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));

  assert.equal((await guard.run("addon.test", reply(200), true)).status, 200);
  assert.deepEqual(guard.diagnostics(), []);
});

test("a second interactive call waits while the interactive trial is in flight", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));

  let released = () => {};
  const trial = guard.run("addon.test", () => new Promise<Response>((resolve) => { released = () => resolve(new Response("{}")); }), true);
  await assert.rejects(guard.run("addon.test", reply(200), true), (error: unknown) => error instanceof GuardRejection && /being retried/.test(error.message));
  released();
  await trial;
});

test("a background call still fails fast and leaves the trial slot to the person", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));

  let called = false;
  await assert.rejects(
    guard.run("addon.test", async () => { called = true; return new Response("{}"); }),
    (error: unknown) => error instanceof GuardRejection && /the next attempt is in/.test(error.message),
  );
  assert.equal(called, false);
  assert.equal(guard.diagnostics()[0].state, "open", "the slot is still there for an interactive call");
  assert.equal((await guard.run("addon.test", reply(200), true)).status, 200);
});

test("a failed interactive trial doubles the cooldown", async () => {
  const { guard, advance } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));

  await assert.rejects(guard.run("addon.test", boom, true), /connection refused/);

  advance(30_000);
  await assert.rejects(guard.run("addon.test", reply(200)), GuardRejection);
  advance(30_000);
  assert.equal((await guard.run("addon.test", reply(200))).status, 200);
});

test("the refusal carries a 503, its key and the retry-after", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("addon.test", boom));

  await assert.rejects(guard.run("addon.test", reply(200)), (error: unknown) => {
    assert.ok(error instanceof GuardRejection);
    assert.equal(error.status, 503);
    assert.equal(error.messageKey, "err.hostUnavailable");
    assert.equal(error.retryAfterMs, 30_000);
    assert.deepEqual(error.vars, { host: "addon.test", seconds: 30 });
    return true;
  });
});

test("a Retry-After pause outweighs the default cooldown", async () => {
  const { guard, advance } = harness();
  assert.equal((await guard.run("addon.test", reply(429, { "retry-after": "90" }))).status, 429);

  const [entry] = guard.diagnostics();
  assert.equal(entry.state, "open");
  assert.equal(entry.opensInSeconds, 90);

  advance(60_000);
  await assert.rejects(guard.run("addon.test", reply(200)), GuardRejection);
  advance(30_000);
  assert.equal((await guard.run("addon.test", reply(200))).status, 200);
});

test("no more than the configured number of requests reach one host at a time", async () => {
  const { guard } = harness({ maxConcurrent: 2 });
  let active = 0;
  let peak = 0;
  const release: Array<() => void> = [];
  const started = Array.from({ length: 4 }, () => guard.run("addon.test", () => new Promise<Response>((resolve) => {
    active += 1; peak = Math.max(peak, active);
    release.push(() => { active -= 1; resolve(new Response("{}")); });
  })));

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 2);
  while (release.length) release.shift()!();
  await new Promise((resolve) => setImmediate(resolve));
  while (release.length) release.shift()!();
  await Promise.all(started);
  assert.equal(peak, 2);
});

test("requests are spaced apart only when a gap is configured", async () => {
  const record = (gap: number) => {
    const waits: number[] = [];
    let now = 1000;
    const guard = new OutboundGuard(config({ minIntervalMs: gap }), () => now, async (ms) => { waits.push(ms); now += ms; });
    return { waits, run: () => Promise.all(Array.from({ length: 3 }, () => guard.run("addon.test", reply(200)))) };
  };

  const spaced = record(200);
  await spaced.run();
  assert.deepEqual(spaced.waits, [200, 200]);

  const immediate = record(0);
  await immediate.run();
  assert.deepEqual(immediate.waits, []);
});

test("hosts do not share a breaker", async () => {
  const { guard } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) await assert.rejects(guard.run("broken.test", boom));
  assert.equal((await guard.run("healthy.test", reply(200))).status, 200);
});

const WEB = { key: "k-web", name: "Slow films" };
const TV = { key: "k-tv", name: "Quick films" };
const ask = (guard: OutboundGuard, addon: { key: string; name: string } | undefined, task: () => Promise<Response>, interactive = false, signal?: AbortSignal) =>
  guard.runJson("shared.example", task, { deadlineMs: 1_000, maxBytes: 1024, addon, interactive, signal });
const refused = async (): Promise<Response> => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
};
const brokeOff = async (): Promise<Response> => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
};
const fails = async (guard: OutboundGuard, addon: { key: string; name: string } | undefined, task: () => Promise<Response>, times: number) => {
  for (let index = 0; index < times; index += 1) await assert.rejects(ask(guard, addon, task));
};
const row = (guard: OutboundGuard, addon?: string) => guard.diagnostics().find((item) => ("addon" in item ? item.addon : undefined) === addon);

for (const [what, task] of [
  ["timeouts", ownTimeout], ["server errors", reply(502)], ["refusals for asking too often", reply(429)],
  ["pages in place of JSON", async () => new Response("<html>", { headers: { "content-type": "text/html" } })], ["broken connections", brokeOff],
] as const) {
  test(`${what} of one installation leave another on the same host in service`, async () => {
    const { guard } = harness();
    await fails(guard, WEB, task, 3);
    await assert.rejects(ask(guard, WEB, async () => jsonReply()), GuardRejection);
    assert.deepEqual(await ask(guard, TV, async () => jsonReply({ ok: true })), { ok: true });
    assert.equal(row(guard, WEB.name)?.state, "open", "the answer of the other one does not put it back");
    assert.equal(row(guard), undefined, "nothing is held against the host");
  });
}

test("a trial of one installation does not hold up another", async () => {
  const { guard, advance } = harness();
  await fails(guard, WEB, reply(503), 3);
  await fails(guard, TV, reply(503), 3);
  advance(30_000);
  let answer!: (response: Response) => void;
  const slow = ask(guard, WEB, () => new Promise((resolve) => { answer = resolve; }), true);
  await assert.rejects(ask(guard, WEB, async () => jsonReply(), true), GuardRejection, "one trial of its own at a time");
  await ask(guard, TV, async () => jsonReply(), true);
  assert.equal(row(guard, TV.name), undefined);
  answer(jsonReply());
  await slow;
  assert.equal(row(guard, WEB.name)?.state, "closed");
});

test("a trial a person gave up leaves the addon paused for the background, and says so", async () => {
  const { guard, advance } = harness();
  await fails(guard, WEB, reply(503), 3);
  const gone = new AbortController();
  const left = ask(guard, WEB, () => new Promise<Response>(() => undefined), true, gone.signal);
  gone.abort();
  await assert.rejects(left);
  assert.equal(guard.closedFor("shared.example", WEB.key), 30_000);
  await assert.rejects(ask(guard, WEB, async () => jsonReply()), GuardRejection);
  advance(30_000);
  assert.equal(guard.closedFor("shared.example", WEB.key), 0);
  await ask(guard, WEB, async () => jsonReply());
});

test("a host nobody can connect to is out for every installation", async () => {
  const { guard } = harness();
  await fails(guard, WEB, refused, 2);
  await fails(guard, TV, refused, 1);
  let calls = 0;
  for (const addon of [WEB, TV, undefined]) await assert.rejects(ask(guard, addon, async () => { calls += 1; return jsonReply(); }), GuardRejection);
  assert.equal(calls, 0);
  assert.equal(row(guard)?.state, "open");
  assert.equal(row(guard, WEB.name), undefined, "none of them is blamed for it");
  assert.equal(guard.closedFor("shared.example", TV.key), 30_000);
});

test("a dead host is tried by each installation, and one failed round doubles the pause once", async () => {
  const { guard, advance } = harness();
  await fails(guard, WEB, refused, 3);
  advance(30_000);
  const ends: Array<() => void> = [];
  const trial = (addon: typeof WEB) => ask(guard, addon, () => new Promise((_resolve, reject) => { ends.push(() => void refused().catch(reject)); }));
  const both = [trial(WEB), trial(TV)].map((call) => assert.rejects(call));
  await tick();
  assert.equal(ends.length, 2);
  for (const end of ends) end();
  await Promise.all(both);
  assert.equal(guard.closedFor("shared.example"), 60_000);
});

test("any answer puts a host back, and its late one stays with the installation", async () => {
  const { guard, advance } = harness();
  await fails(guard, WEB, refused, 3);
  advance(30_000);
  await assert.rejects(ask(guard, WEB, reply(502)));
  assert.deepEqual(await ask(guard, TV, async () => jsonReply({ ok: true })), { ok: true });
  assert.equal(row(guard), undefined);
  assert.equal(row(guard, WEB.name)?.failures, 1);
});

test("a trial given up or timed out frees its place on both", async () => {
  const { guard, advance } = harness();
  await fails(guard, WEB, refused, 3);
  advance(30_000);
  const gone = new AbortController();
  const left = ask(guard, WEB, () => new Promise<Response>(() => undefined), true, gone.signal);
  gone.abort();
  await assert.rejects(left);
  await assert.rejects(ask(guard, WEB, ownTimeout, true));
  assert.deepEqual(await ask(guard, WEB, async () => jsonReply({ ok: true }), true), { ok: true });
});

test("what no addon asked for is counted apart from the addons of its host", async () => {
  const { guard } = harness();
  for (let index = 0; index < 3; index += 1) await guard.run("shared.example", reply(502));
  await assert.rejects(guard.run("shared.example", reply(200)), GuardRejection);
  await ask(guard, TV, async () => jsonReply());
  assert.equal(guard.closedFor("shared.example"), 30_000);
  assert.equal(guard.closedFor("shared.example", TV.key), 0);
});

test("installations share the places of their host", async () => {
  const { guard } = harness({ maxConcurrent: 1 });
  let answer!: (response: Response) => void;
  const first = ask(guard, WEB, () => new Promise((resolve) => { answer = resolve; }));
  let started = false;
  const second = ask(guard, TV, async () => { started = true; return jsonReply(); });
  await tick();
  assert.equal(started, false);
  answer(jsonReply());
  await Promise.all([first, second]);
  assert.equal(started, true);
});

test("a dead address behind a redirect is not held against the host that sent it", async (t) => {
  setDnsLookup((_host, options, callback) => options.all ? callback(null, [{ address: "93.184.216.34", family: 4 }]) : callback(null, "93.184.216.34", 4));
  setFetchTransport(async (url) => url.hostname === "away.example" ? refused() : Response.redirect("https://away.example/x", 302));
  t.after(() => { setDnsLookup(); setFetchTransport(); });
  const { guard } = harness();
  await fails(guard, WEB, () => safeFetch("https://shared.example/a"), 3);
  await ask(guard, TV, async () => jsonReply());
  assert.equal(row(guard, WEB.name)?.state, "open");
});

test("an outage that ended returns the installations it paused", async () => {
  const { guard, advance } = harness();
  await fails(guard, WEB, reply(502), 3);
  advance(1_000);
  await fails(guard, TV, ownTimeout, 3);
  guard.closeAfterOutage(1_000_500);
  assert.equal(guard.closedFor("shared.example", TV.key), 0);
  assert.ok(guard.closedFor("shared.example", WEB.key) > 0);
});

test("a paused addon is named in its refusal, its key in none of the log", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "stremio-outbound-names-"));
  await initLogger(folder);
  const { guard } = harness();
  await fails(guard, WEB, reply(503), 3);
  await assert.rejects(ask(guard, WEB, reply(200)), (error: GuardRejection) => error.host === WEB.name);
  await flushLog();
  const text = await readFile(path.join(folder, "app.log"), "utf8");
  assert.match(text, /Circuit breaker opened for the addon.*"addon":"Slow films"/);
  assert.ok(!text.includes(WEB.key));
});

test("the guard can be switched off entirely", async () => {
  let now = 0;
  const guard = new OutboundGuard(config({ enabled: false }), () => now, async () => undefined);
  for (let attempt = 0; attempt < 5; attempt += 1) await assert.rejects(guard.run("addon.test", boom));
  assert.equal((await guard.run("addon.test", reply(200))).status, 200);
  assert.deepEqual(guard.diagnostics(), []);
});

test("Retry-After is read both as seconds and as a date", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(retryAfterMs("30", now), 30_000);
  assert.equal(retryAfterMs("0", now), undefined);
  assert.equal(retryAfterMs(null, now), undefined);
  assert.equal(retryAfterMs("nonsense", now), undefined);
  assert.equal(retryAfterMs("Thu, 01 Jan 2026 00:01:00 GMT", now), 60_000);
  assert.equal(retryAfterMs("Thu, 01 Jan 2020 00:00:00 GMT", now), undefined);
});

test("the environment falls back to sane defaults", () => {
  const defaults = configFromEnv({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.maxConcurrent, 8);
  assert.equal(defaults.minIntervalMs, 0);
  assert.equal(defaults.failureThreshold, 5);
  assert.equal(defaults.countTimeoutsAsFailure, true);
  assert.equal(configFromEnv({ ADDON_GUARD: "0" }).enabled, false);
  assert.equal(configFromEnv({ ADDON_MAX_CONCURRENT: "0" }).maxConcurrent, 8);
  assert.equal(configFromEnv({ ADDON_MAX_CONCURRENT: "8" }).maxConcurrent, 8);
  assert.equal(configFromEnv({ ADDON_BREAKER_COOLDOWN_MS: "5" }).cooldownMs, 30_000);
});

test("the metadata guard is slower and does not count our own timeouts", () => {
  const defaults = metadataConfigFromEnv({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.maxConcurrent, 2);
  assert.equal(defaults.minIntervalMs, 1500);
  assert.equal(defaults.maxQueue, 4);
  assert.equal(defaults.failureThreshold, 3);
  assert.equal(defaults.cooldownMs, 30_000);
  assert.equal(defaults.maxCooldownMs, 300_000);
  assert.equal(defaults.countTimeoutsAsFailure, false);
  assert.equal(metadataConfigFromEnv({ WIKIDATA_GUARD: "0" }).enabled, false);
});

test("aborting a queued runJson removes it and the next waiter takes the slot", async () => {
  const { guard } = harness({ maxConcurrent: 1, maxQueue: 4 });
  let releaseFirst = () => {};
  const first = guard.runJson("queue.test", () => new Promise<Response>((resolve) => {
    releaseFirst = () => resolve(jsonReply());
  }), { deadlineMs: 5_000, maxBytes: 1024 });
  await tick();

  const controller = new AbortController();
  const aborted = guard.runJson("queue.test", () => Promise.resolve(jsonReply()), {
    signal: controller.signal, deadlineMs: 5_000, maxBytes: 1024,
  });
  let followingCalled = false;
  const following = guard.runJson("queue.test", () => {
    followingCalled = true;
    return Promise.resolve(jsonReply());
  }, { deadlineMs: 5_000, maxBytes: 1024 });
  await tick();
  assert.equal(guard.diagnostics()[0]?.queued, 2);

  controller.abort();
  await assert.rejects(aborted, (error: unknown) => error instanceof OutboundError && error.code === "cancelled");
  assert.equal(guard.diagnostics()[0]?.queued, 1);
  assert.equal(followingCalled, false);

  releaseFirst();
  await first;
  await following;
  assert.equal(followingCalled, true);
});

test("an abort after admission is cancelled and is not an outage", async () => {
  const { guard } = harness();
  const controller = new AbortController();
  let admitted = false;
  const request = guard.runJson("abort.test", (signal) => {
    admitted = true;
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, { signal: controller.signal, deadlineMs: 5_000, maxBytes: 1024 });
  await tick();
  assert.equal(admitted, true);

  controller.abort();
  await assert.rejects(request, (error: unknown) => error instanceof OutboundError && error.code === "cancelled");
  assert.deepEqual(guard.diagnostics(), []);
});

test("the deadline starts at admission, not while queued", async () => {
  const { guard } = harness({ maxConcurrent: 1 });
  let releaseFirst = () => {};
  const first = guard.runJson("deadline.test", () => new Promise<Response>((resolve) => {
    releaseFirst = () => resolve(jsonReply());
  }), { deadlineMs: 5_000, maxBytes: 1024 });
  await tick();

  const second = guard.runJson("deadline.test", () => Promise.resolve(jsonReply({ value: 2 })), {
    deadlineMs: 80, maxBytes: 1024,
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(guard.diagnostics()[0]?.queued, 1);

  releaseFirst();
  await first;
  assert.deepEqual(await second, { value: 2 });
});

test("the deadline covers reading the body", async () => {
  const { guard } = harness();
  const stream = new ReadableStream<Uint8Array>({ start() {} });
  const request = guard.runJson("body.test", () => Promise.resolve(new Response(stream, {
    headers: { "content-type": "application/json" },
  })), { deadlineMs: 40, maxBytes: 1024 });
  const keepAlive = setTimeout(() => undefined, 200);
  try {
    await assert.rejects(request, (error: unknown) => error instanceof OutboundError && error.code === "timeout");
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(guard.diagnostics()[0]?.failures, 1);
});

test("too-large and invalid JSON answers count as failures", async () => {
  const tooLarge = harness();
  await assert.rejects(tooLarge.guard.runJson("large.test", () => Promise.resolve(new Response("x".repeat(20), {
    headers: { "content-type": "application/json" },
  })), { deadlineMs: 5_000, maxBytes: 10 }), (error: unknown) => error instanceof OutboundError && error.code === "too-large");
  assert.equal(tooLarge.guard.diagnostics()[0]?.failures, 1);

  const badJson = harness();
  await assert.rejects(badJson.guard.runJson("bad-json.test", () => Promise.resolve(new Response("{", {
    headers: { "content-type": "application/json" },
  })), { deadlineMs: 5_000, maxBytes: 1024 }), (error: unknown) => error instanceof OutboundError && error.code === "invalid-json");
  assert.equal(badJson.guard.diagnostics()[0]?.failures, 1);

  const notJson = harness();
  await assert.rejects(notJson.guard.runJson("not-json.test", () => Promise.resolve(new Response("{}", {
    headers: { "content-type": "text/plain" },
  })), { deadlineMs: 5_000, maxBytes: 1024 }), (error: unknown) => error instanceof OutboundError && error.code === "invalid-json");
  assert.equal(notJson.guard.diagnostics()[0]?.failures, 1);
});

test("runJson keeps an explained validation error for the caller", async () => {
  const { guard } = harness({ failureThreshold: 1 });
  const failure = new AppError("Invalid URL.", "err.invalidUrl");

  await assert.rejects(guard.runJson("validation.test", async () => { throw failure; }, {
    deadlineMs: 5_000, maxBytes: 1024,
  }), (error: unknown) => error === failure);

  assert.equal(guard.diagnostics()[0]?.failures, 1);
});

test("queued keys are served round-robin", async () => {
  const { guard } = harness({ maxConcurrent: 1, maxQueue: 20 });
  let releaseFirst = () => {};
  const first = guard.runJson("fair.test", () => new Promise<Response>((resolve) => {
    releaseFirst = () => resolve(jsonReply());
  }), { key: "a", deadlineMs: 5_000, maxBytes: 1024 });
  await tick();

  const order: string[] = [];
  const queuedA = Array.from({ length: 10 }, (_, index) => guard.runJson("fair.test", () => {
    order.push(`a${index}`);
    return Promise.resolve(jsonReply());
  }, { key: "a", deadlineMs: 5_000, maxBytes: 1024 }));
  const queuedB = guard.runJson("fair.test", () => {
    order.push("b");
    return Promise.resolve(jsonReply());
  }, { key: "b", deadlineMs: 5_000, maxBytes: 1024 });
  await tick();
  assert.equal(guard.diagnostics()[0]?.queued, 11);

  releaseFirst();
  await first;
  await Promise.all([...queuedA, queuedB]);
  assert.deepEqual(order.slice(0, 2), ["b", "a0"]);
});

test("the breaker log carries a fixed reason, never the upstream text", async () => {
  const logDir = await mkdtemp(path.join(os.tmpdir(), "stremio-outbound-log-"));
  await initLogger(logDir);
  const { guard } = harness({ failureThreshold: 1 });
  await assert.rejects(guard.run("addon.test", async () => {
    throw new Error("fetch failed https://x/catalog/movie/top/search=zz-sentinel.json");
  }), /zz-sentinel/);
  await flushLog();

  const lines = await readFile(path.join(logDir, "app.log"), "utf8");
  assert.equal(lines.includes("zz-sentinel"), false);
  assert.match(lines, /"reason":"network"/);
});

test("a host slot stays occupied until its body is read", async () => {
  const { guard } = harness({ maxConcurrent: 1, maxQueue: 4 });
  const calls = new Map<string, number>();
  const record = (host: string, response: () => Response) => {
    calls.set(host, (calls.get(host) ?? 0) + 1);
    return Promise.resolve(response());
  };
  const blocked = blockedBody();
  const first = guard.runBody(
    "same.test",
    () => record("same.test", () => blocked.response),
    (response, signal) => readLimitedBody(response, 1024, signal),
    { deadlineMs: 5_000 },
  );
  await tick();

  const second = guard.runBody(
    "same.test",
    () => record("same.test", () => new Response(Uint8Array.of(2))),
    (response, signal) => readLimitedBody(response, 1024, signal),
    { deadlineMs: 5_000 },
  );
  const other = guard.runBody(
    "other.test",
    () => record("other.test", () => new Response(Uint8Array.of(3))),
    (response, signal) => readLimitedBody(response, 1024, signal),
    { deadlineMs: 5_000 },
  );
  await tick();

  assert.equal(calls.get("same.test"), 1);
  assert.equal(calls.get("other.test"), 1, "another host does not wait behind the blocked body");
  assert.equal(guard.diagnostics().find((entry) => entry.host === "same.test")?.queued, 1);

  blocked.close();
  const [firstBody, secondBody, otherBody] = await Promise.all([first, second, other]);
  assert.deepEqual([...firstBody, ...secondBody], [1, 2]);
  assert.deepEqual([...otherBody], [3]);
  assert.equal(calls.get("same.test"), 2);
});

test("a blocked body times out, cancels, and releases the next waiter", async () => {
  const { guard } = harness({ maxConcurrent: 1, maxQueue: 2 });
  const keepAlive = setTimeout(() => undefined, 200);
  const blocked = blockedBody();
  try {
    const first = guard.runBody(
      "deadline-body.test",
      () => Promise.resolve(blocked.response),
      (response, signal) => readLimitedBody(response, 1024, signal),
      { deadlineMs: 30 },
    );
    const firstRejection = assert.rejects(first, (error: unknown) =>
      error instanceof OutboundError && error.code === "timeout");
    await tick();

    let followingCalled = false;
    const following = guard.runBody(
      "deadline-body.test",
      () => {
        followingCalled = true;
        return Promise.resolve(new Response(Uint8Array.of(4)));
      },
      (response, signal) => readLimitedBody(response, 1024, signal),
      { deadlineMs: 1_000 },
    );
    await tick();
    assert.equal(followingCalled, false);

    await firstRejection;
    assert.deepEqual([...await following], [4]);
    assert.equal(blocked.cancelled(), true);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("caller abort releases an admitted body without failing the host", async () => {
  const { guard } = harness({ maxConcurrent: 1, maxQueue: 2 });
  const blocked = blockedBody();
  const controller = new AbortController();
  const first = guard.runBody(
    "caller-body.test",
    () => Promise.resolve(blocked.response),
    (response, signal) => readLimitedBody(response, 1024, signal),
    { signal: controller.signal, deadlineMs: 5_000 },
  );
  await tick();

  const following = guard.runBody(
    "caller-body.test",
    () => Promise.resolve(new Response(Uint8Array.of(5))),
    (response, signal) => readLimitedBody(response, 1024, signal),
    { deadlineMs: 1_000 },
  );
  controller.abort();

  await assert.rejects(first, (error: unknown) =>
    error instanceof OutboundError && error.code === "cancelled");
  assert.deepEqual([...await following], [5]);
  assert.deepEqual(guard.diagnostics(), []);
});

test("runBody keeps status and body policy outcomes out of breaker accounting", async () => {
  const { guard } = harness({ maxConcurrent: 2, maxQueue: 2 });
  const status = (code: number) => guard.runBody(
    `status-${code}.test`,
    () => Promise.resolve(new Response(null, { status: code })),
    async (response) => response.status,
    { deadlineMs: 1_000 },
  );

  assert.equal(await status(404), 404);
  assert.deepEqual(guard.diagnostics(), []);
  assert.equal(await status(503), 503);
  assert.equal(guard.diagnostics()[0]?.failures, 1);
  assert.equal(await status(429), 429);
  assert.equal(guard.diagnostics().find((entry) => entry.host === "status-429.test")?.failures, 1);

  const policy = harness();
  await policy.guard.runBody(
    "policy.test",
    () => Promise.resolve(new Response("x".repeat(20))),
    async (response, signal) => {
      try {
        return await readLimitedBody(response, 10, signal);
      } catch (error) {
        if (error instanceof ResponseTooLargeError) return Buffer.alloc(0);
        throw error;
      }
    },
    { deadlineMs: 1_000 },
  );
  await policy.guard.runBody(
    "empty.test",
    () => Promise.resolve(new Response("")),
    async () => ({ reason: "empty" }),
    { deadlineMs: 1_000 },
  );
  await policy.guard.runBody(
    "type.test",
    () => Promise.resolve(new Response("not an image")),
    async () => ({ reason: "content-type" }),
    { deadlineMs: 1_000 },
  );
  assert.deepEqual(policy.guard.diagnostics(), []);
});

test("an aborted metadata body releases its host slot without failing the host", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const controller = new AbortController();
  const request = guardedMetadataBody(
    "https://query.wikidata.org/sparql",
    {},
    (response, signal) => readLimitedBody(response, 1024, signal),
    { signal: controller.signal, deadlineMs: 5_000 },
    async () => new Response(body),
  );
  while (!body.locked) await tick();
  controller.abort();

  await assert.rejects(request, (error: unknown) =>
    error instanceof OutboundError && error.code === "cancelled");
  assert.equal(cancelled, true);
  assert.deepEqual(metadataOutbound.diagnostics(), []);
});

test("a metadata body deadline releases its host slot without failing the host", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const request = guardedMetadataBody(
    "https://metadata-deadline.example/",
    {},
    (response, signal) => readLimitedBody(response, 1024, signal),
    { deadlineMs: 20 },
    async () => new Response(body),
  );
  while (!body.locked) await tick();

  const keepAlive = setTimeout(() => undefined, 100);
  try {
    await assert.rejects(request, (error: unknown) =>
      error instanceof OutboundError && error.code === "timeout");
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(cancelled, true);
  assert.deepEqual(metadataOutbound.diagnostics(), []);
});

test("runBody keeps an explained validation error for the caller", async () => {
  const { guard } = harness({ failureThreshold: 1 });
  const failure = new AppError("Invalid URL.", "err.invalidUrl");

  await assert.rejects(guard.runBody("body-validation.test", async () => { throw failure; }, async () => "unused", {
    deadlineMs: 5_000,
  }), (error: unknown) => error === failure);

  assert.equal(guard.diagnostics()[0]?.failures, 1);
});

test("raceAbort leaves no unhandled rejection behind when its signal has already ended", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", note);
  try {
    await assert.rejects(raceAbort(Promise.reject(new Error("late")), AbortSignal.abort(new Error("ended"))), /ended/);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", note);
  }
  assert.deepEqual(unhandled, []);
});
