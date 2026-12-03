import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  verify,
} from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { OutgoingMessage } from "./sender.js";
import type { DestinationRow } from "./store.js";
import {
  createWebPushTransport,
  loadVapidKeys,
  pushEndpointAllowed,
  vapidAuthorization,
  vapidLoader,
  VAPID_RETRY_MS,
  type VapidKeys,
} from "./web-push.js";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const ENDPOINT = "https://fcm.googleapis.com/send/device-1";

const keys = (): VapidKeys => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  return {
    publicKey: Buffer.from(der).subarray(-65).toString("base64url"),
    privatePem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
};

const destination = (endpoint = ENDPOINT): DestinationRow => ({
  id: "push-1",
  owner: "usr_owner",
  kind: "push",
  detail: "titles",
  topic: null,
  endpoint,
  data: JSON.stringify({ p256dh: "p", auth: "a", origin: "https://example.test" }),
  disabledReason: null,
});

const message: OutgoingMessage = {
  title: "",
  body: "",
  kind: "episode.released",
  urgent: false,
  deliveryId: "delivery-1",
};

test("the push endpoint allow-list is exact and refuses SSRF inputs", () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/send/1",
    "https://updates.push.services.mozilla.com/wpush/v2/1",
    "https://web.push.apple.com/1",
    "https://wns2-par02p.notify.windows.com/?token=1",
    "https://fcm.googleapis.com:443/send/1",
  ]) assert.equal(pushEndpointAllowed(endpoint), true, endpoint);

  for (const endpoint of [
    "http://fcm.googleapis.com/send/1",
    "https://fcm.googleapis.com:8443/send/1",
    "https://user:password@fcm.googleapis.com/send/1",
    "https://evil.push.apple.com.example.org/send/1",
    "https://127.0.0.1/send/1",
    `https://fcm.googleapis.com/${"x".repeat(1000)}`,
  ]) assert.equal(pushEndpointAllowed(endpoint), false, endpoint);
});

test("VAPID keys are created once with mode 0600 and reused", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "web-push-keys-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await loadVapidKeys(dir);
  const file = path.join(dir, "push-vapid.json");
  // Windows has no POSIX file modes: stat reports 0o666 whatever was asked.
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  const second = await loadVapidKeys(dir);
  assert.deepEqual(second, first);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), first);
});

test("an unparsable VAPID file throws and is never replaced", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "web-push-invalid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "push-vapid.json");
  const invalid = "{not-json";
  await writeFile(file, invalid);
  await assert.rejects(loadVapidKeys(dir));
  assert.equal(await readFile(file, "utf8"), invalid);
});

test("the VAPID JWT verifies and is reused while it has more than an hour left", () => {
  const value = keys();
  const first = vapidAuthorization(ENDPOINT, value, "https://example.test", NOW);
  const second = vapidAuthorization(ENDPOINT, value, "https://example.test", NOW + 60 * 60_000);
  assert.equal(second, first, "more than eleven hours remain");

  const match = /^vapid t=([^,]+), k=(.+)$/.exec(first);
  assert.ok(match);
  assert.equal(match[2], value.publicKey);
  const [header, claims, signature] = match[1]!.split(".");
  assert.ok(header && claims && signature);
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), { typ: "JWT", alg: "ES256" });
  assert.deepEqual(JSON.parse(Buffer.from(claims, "base64url").toString()), {
    aud: "https://fcm.googleapis.com",
    exp: Math.floor(NOW / 1000) + 12 * 60 * 60,
    sub: "https://example.test",
  });
  assert.equal(verify(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    { key: createPublicKey(value.privatePem), dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  ), true);
});

test("the transport sends an empty VAPID request without a body", async (t) => {
  const value = keys();
  const calls: Array<{ endpoint: string; init: RequestInit; options: unknown }> = [];
  const transport = createWebPushTransport({
    keys: async () => value,
    enabled: () => true,
    now: () => NOW,
    fetch: async (endpoint, init, options) => {
      calls.push({ endpoint, init, options });
      return new Response(null, { status: 201 });
    },
  });
  assert.equal(transport.wake, true);
  assert.deepEqual(await transport.send(destination(), message), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.endpoint, ENDPOINT);
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(calls[0]!.init.body, undefined);
  assert.deepEqual(calls[0]!.options, { allowLan: false });
  assert.equal((calls[0]!.init.headers as Record<string, string>).TTL, "86400");
  assert.equal((calls[0]!.init.headers as Record<string, string>).Urgency, "normal");
  assert.equal((calls[0]!.init.headers as Record<string, string>)["Content-Length"], "0");
  assert.match((calls[0]!.init.headers as Record<string, string>).Authorization!, /^vapid t=/);
});

test("404 and 410 delete, while 403 keeps and warns once per host per hour", async (t) => {
  const value = keys();
  let now = NOW;
  const logs: Array<Record<string, unknown>> = [];
  const statuses = [410, 403, 403, 403, 404];
  const transport = createWebPushTransport({
    keys: async () => value,
    enabled: () => true,
    now: () => now,
    log: (_level, _message, details) => { logs.push(details); },
    fetch: async () => new Response(
      statuses[0] === 403 ? JSON.stringify({ reason: "BadJwtToken" }) : null,
      { status: statuses.shift()! },
    ),
  });
  assert.deepEqual(await transport.send(destination(), message), {
    ok: false, retry: false, gone: "delete", reason: "http 410",
  });
  const refused = await transport.send(destination(), message);
  assert.deepEqual(refused, {
    ok: false, retry: false, reason: "push service refused the request (http 403)",
  });
  assert.equal("gone" in refused, false);
  assert.deepEqual(logs, [{
    host: "fcm.googleapis.com",
    status: 403,
    reason: "BadJwtToken",
  }]);
  now += 59 * 60_000;
  await transport.send(destination(), message);
  assert.equal(logs.length, 1);
  now += 60_000;
  await transport.send(destination(), message);
  assert.equal(logs.length, 2);
  assert.deepEqual(await transport.send(destination(), message), {
    ok: false, retry: false, gone: "delete", reason: "http 404",
  });
});

test("429 and 5xx retry with Retry-After, and the channel switch stops sends", async (t) => {
  const value = keys();
  const statuses: Array<[number, string | null]> = [[503, "120"]];
  let fetches = 0;
  const transport = createWebPushTransport({
    keys: async () => value,
    enabled: () => fetches === 0,
    now: () => NOW,
    fetch: async () => {
      fetches += 1;
      const [status, after] = statuses.shift()!;
      return new Response(null, { status, headers: after ? { "retry-after": after } : undefined });
    },
  });
  assert.deepEqual(await transport.send(destination(), message), {
    ok: false, retry: true, retryAfterMs: 120_000, reason: "http 503",
  });
  const off = createWebPushTransport({
    keys: async () => value,
    enabled: () => false,
    fetch: async () => { throw new Error("must not fetch"); },
  });
  assert.deepEqual(await off.send(destination(), message), {
    ok: false, retry: false, reason: "channel off",
  });
});

test("a failed key load is retried after a minute, not kept until restart", async () => {
  let now = NOW;
  let calls = 0;
  const good = keys();
  const loader = vapidLoader("/unused", {
    now: () => now,
    load: async () => {
      calls += 1;
      if (calls === 1) throw new Error("damaged");
      return good;
    },
  });
  await assert.rejects(loader(), /damaged/);
  await assert.rejects(loader(), /damaged/);
  assert.equal(calls, 1);
  now += VAPID_RETRY_MS;
  assert.deepEqual(await loader(), good);
  assert.deepEqual(await loader(), good);
  assert.equal(calls, 2);
});
