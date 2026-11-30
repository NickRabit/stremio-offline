import assert from "node:assert/strict";
import test from "node:test";
import { createNtfyTransport, ntfyTopic, subscribeUrl } from "./ntfy.js";
import { notificationFetch } from "./outbound.js";
import type { DestinationRow, NtfyChannel } from "./store.js";
import type { OutgoingMessage } from "./sender.js";

const channel = (overrides: Partial<NtfyChannel> = {}): NtfyChannel => ({
  enabled: true,
  server: "https://ntfy.example",
  allowLan: false,
  token: "",
  ...overrides,
});

const destination: DestinationRow = {
  id: "dest-1",
  owner: "usr_1",
  kind: "ntfy",
  detail: "titles",
  topic: "abcdefghijklmnopqrstuvwxyz",
  endpoint: null,
  data: null,
  disabledReason: null,
};

const message = (overrides: Partial<OutgoingMessage> = {}): OutgoingMessage => ({
  title: "Stremio Offline",
  body: "A new episode is out",
  kind: "episode.released",
  urgent: false,
  deliveryId: "delivery-1",
  ...overrides,
});

const fakeFetch = (
  response: () => Response | Promise<Response>,
): {
  fetch: typeof notificationFetch;
  calls: Array<{ url: string; init: RequestInit; options: { allowLan: boolean } }>;
} => {
  const calls: Array<{ url: string; init: RequestInit; options: { allowLan: boolean } }> = [];
  return {
    calls,
    fetch: (async (url, init, options) => {
      calls.push({ url, init, options });
      return response();
    }) as typeof notificationFetch,
  };
};

const bodyResponse = (status: number, headers: HeadersInit = {}, canceled?: () => void): Response =>
  new Response(new ReadableStream({ cancel() { canceled?.(); } }), { status, headers });

test("the ntfy topic is 26 base32 characters and has 1,000 distinct values", () => {
  const values = new Set<string>();
  for (let index = 0; index < 1_000; index += 1) values.add(ntfyTopic());
  assert.equal(values.size, 1_000);
  for (const value of values) {
    assert.equal(value.length, 26);
    assert.match(value, /^[a-z2-7]+$/);
  }
  assert.equal(subscribeUrl("https://ntfy.example///", "abc"), "https://ntfy.example/abc");
});

test("the transport posts the message headers and a bearer token only when set", async (t) => {
  const canceled: number[] = [];
  const fake = fakeFetch(() => bodyResponse(200, {}, () => canceled.push(1)));
  const transport = createNtfyTransport({ channel: () => channel({ token: "secret-token" }), fetch: fake.fetch });
  assert.deepEqual(await transport.send(destination, message({ urgent: true })), { ok: true });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]!.url, "https://ntfy.example/abcdefghijklmnopqrstuvwxyz");
  assert.deepEqual(fake.calls[0]!.options, { allowLan: false });
  assert.equal(fake.calls[0]!.init.method, "POST");
  assert.equal(fake.calls[0]!.init.body, "A new episode is out");
  const headers = new Headers(fake.calls[0]!.init.headers);
  assert.equal(headers.get("title"), "Stremio Offline");
  assert.equal(headers.get("priority"), "high");
  assert.equal(headers.get("authorization"), "Bearer secret-token");
  assert.equal(headers.get("markdown"), null);
  assert.equal(headers.get("click"), null);
  assert.equal(headers.get("attach"), null);
  assert.equal(headers.get("tags"), null);
  assert.deepEqual(canceled, [1]);

  const plain = fakeFetch(() => bodyResponse(200));
  await createNtfyTransport({ channel: () => channel(), fetch: plain.fetch }).send(destination, message());
  const plainHeaders = new Headers(plain.calls[0]!.init.headers);
  assert.equal(plainHeaders.get("priority"), "default");
  assert.equal(plainHeaders.get("authorization"), null);

  const lan = fakeFetch(() => bodyResponse(200));
  await createNtfyTransport({ channel: () => channel({ allowLan: true }), fetch: lan.fetch }).send(destination, message());
  assert.deepEqual(lan.calls[0]!.options, { allowLan: true });
});

test("the transport maps every response class", async (t) => {
  const cases: Array<[number, { ok: boolean; retry?: boolean; gone?: string; reason?: string }]> = [
    [200, { ok: true }],
    [204, { ok: true }],
    [302, { ok: false, retry: false, reason: "http 302" }],
    [400, { ok: false, retry: false, reason: "http 400" }],
    [401, { ok: false, retry: false, gone: "disable", reason: "unauthorized" }],
    [403, { ok: false, retry: false, gone: "disable", reason: "unauthorized" }],
    [404, { ok: false, retry: false, reason: "http 404" }],
    [429, { ok: false, retry: true, reason: "http 429" }],
    [500, { ok: false, retry: true, reason: "http 500" }],
    [503, { ok: false, retry: true, reason: "http 503" }],
  ];
  for (const [status, expected] of cases) {
    await t.test(String(status), async () => {
      let canceled = 0;
      const fake = fakeFetch(() => status === 204 ? new Response(null, { status }) : bodyResponse(status, {}, () => { canceled += 1; }));
      const result = await createNtfyTransport({ channel: () => channel(), fetch: fake.fetch }).send(destination, message());
      assert.deepEqual(result, expected);
      assert.equal(canceled, status === 204 ? 0 : 1);
    });
  }
});

test("Retry-After accepts seconds and an HTTP date", async () => {
  const seconds = fakeFetch(() => bodyResponse(429, { "retry-after": "7" }));
  assert.deepEqual(
    await createNtfyTransport({ channel: () => channel(), fetch: seconds.fetch }).send(destination, message()),
    { ok: false, retry: true, retryAfterMs: 7000, reason: "http 429" },
  );

  const wait = 10_000;
  const date = new Date(Date.now() + wait).toUTCString();
  const dated = fakeFetch(() => bodyResponse(429, { "retry-after": date }));
  const result = await createNtfyTransport({ channel: () => channel(), fetch: dated.fetch }).send(destination, message());
  assert.equal(result.ok, false);
  assert.equal(result.retry, true);
  assert.ok(result.retryAfterMs !== undefined && result.retryAfterMs >= 8_000 && result.retryAfterMs <= wait);
});

test("a thrown request retries without putting the topic, token or body in the reason", async () => {
  const secret = "secret-token";
  const fake = fakeFetch(() => {
    throw new Error(`network failed for ${destination.topic} ${secret} A new episode is out`);
  });
  const result = await createNtfyTransport({ channel: () => channel({ token: secret }), fetch: fake.fetch })
    .send(destination, message());
  assert.deepEqual(result, { ok: false, retry: true, reason: "network error" });
  assert.ok(!JSON.stringify(result).includes(destination.topic!));
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.ok(!JSON.stringify(result).includes("A new episode is out"));
});

test("a channel without a server or a destination without a topic makes no request", async () => {
  const fake = fakeFetch(() => bodyResponse(200));
  for (const [config, row] of [
    [channel({ enabled: false }), destination],
    [channel({ server: "" }), destination],
    [channel(), { ...destination, topic: null }],
  ] as const) {
    const result = await createNtfyTransport({ channel: () => config, fetch: fake.fetch }).send(row, message());
    assert.deepEqual(result, { ok: false, retry: false, reason: "channel off" });
  }
  assert.equal(fake.calls.length, 0);
});

test("the first message after a move to another origin carries no old credentials", async (t) => {
  const { NotificationStore } = await import("./store.js");
  const { openAppDatabase } = await import("../storage/app-database.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "ntfy-origin-"));
  const database = await openAppDatabase({ dataDir: dir });
  t.after(async () => { await database.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = new NotificationStore({ database, users: () => [], now: Date.now, timeZone: () => "UTC" });
  await store.load();
  await store.saveNtfyChannel({ enabled: true, server: "https://old.example", token: "old-token" });

  const fake = fakeFetch(() => bodyResponse(200));
  const transport = createNtfyTransport({ channel: () => store.ntfyChannel(), fetch: fake.fetch });

  await store.saveNtfyChannel({ server: "https://new.example" });
  await transport.send(destination, message());
  assert.equal(fake.calls[0]!.url, `https://new.example/${destination.topic}`);
  assert.equal(new Headers(fake.calls[0]!.init.headers).get("authorization"), null);

  await store.saveNtfyChannel({ server: "https://third.example", token: "third-token" });
  await transport.send(destination, message());
  assert.equal(fake.calls[1]!.url, `https://third.example/${destination.topic}`);
  assert.equal(new Headers(fake.calls[1]!.init.headers).get("authorization"), "Bearer third-token");
});
