import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { readPlexDevOverrides } from "./plex-dev.js";
import { PlexSignInStore } from "./plex-sign-in.js";
import type { MediaServerTransport, MediaServerTransportConfig } from "./media-server-security.js";
import { MediaServerError } from "./media-server-types.js";
import type { PlexTvOperationArgs } from "./plex-vocabulary.js";

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(new URL(`./test-fixtures/plex/${name}.json`, import.meta.url), "utf8")) as unknown;

interface FakePlexTv {
  linked: boolean;
  restricted: boolean;
  calls: Array<{ operation: keyof PlexTvOperationArgs; token?: string }>;
  transport: MediaServerTransport<PlexTvOperationArgs>;
}

const fakePlexTv = async (): Promise<FakePlexTv> => {
  const pinPending = await fixture("pin-pending");
  const pinLinked = await fixture("pin-linked");
  const user = await fixture("user") as Record<string, unknown>;
  const resources = await fixture("resources");
  const state: FakePlexTv = {
    linked: false,
    restricted: false,
    calls: [],
    transport: undefined as never,
  };
  state.transport = {
    requestJson: async (operation, _args, token) => {
      state.calls.push({ operation, ...(token === undefined ? {} : { token }) });
      if (operation === "createPin") return structuredClone(pinPending);
      if (operation === "pollPin") return structuredClone(state.linked ? pinLinked : pinPending);
      if (operation === "user") return { ...structuredClone(user), restricted: state.restricted };
      if (operation === "resources") return structuredClone(resources);
      throw new Error("unexpected operation");
    },
    requestOriginal: async () => { throw new Error("unused"); },
    requestArtwork: async () => { throw new Error("unused"); },
    requestAsset: async () => { throw new Error("unused"); },
    noteRateLimit: () => undefined,
    close: async () => undefined,
  };
  return state;
};

const authority = (id = "usr_admin", secret = "secret") => ({
  actor: { id, secret },
  assertCurrent: () => undefined,
});

test("Plex sign-in creates a code, polls without upstream spam, and projects linked resources", async () => {
  const plex = await fakePlexTv();
  let now = 1_000_000;
  const store = new PlexSignInStore({ clock: () => now, transportFactory: () => plex.transport });
  const created = await store.create(authority(), { purpose: "create" });
  assert.match(created.handle, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(new Date(created.expiresAt).getTime(), now + 15 * 60_000);
  assert.match(created.authUrl, /^https:\/\/app\.plex\.tv\/auth#\?clientID=mconn_[0-9a-f]{32}&code=8lzjqnq8lye02n52jq3fqxf8e&context%5Bdevice%5D%5Bproduct%5D=Stremio%20Offline$/);
  const pollCalls = () => plex.calls.filter((call) => call.operation === "pollPin").length;
  assert.deepEqual(await store.poll(authority(), created.handle), { state: "pending" });
  assert.equal(pollCalls(), 1);
  assert.deepEqual(await store.poll(authority(), created.handle), { state: "pending" });
  assert.equal(pollCalls(), 1, "a second poll inside two seconds is local");
  now += 2_000;
  plex.linked = true;
  const linked = await store.poll(authority(), created.handle);
  assert.equal(linked.state, "linked");
  assert.deepEqual(linked.resources, [{
    index: 0,
    name: "Home",
    productVersion: "1.43.6.11212-fa660d0cd",
    eligible: true,
    connections: [{
      index: 0,
      local: true,
      host: "192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct",
      port: 32400,
    }],
  }, {
    index: 1,
    name: "Shared",
    productVersion: "1.43.6.11212-fa660d0cd",
    eligible: false,
    reason: "shared",
    connections: [{
      index: 0,
      local: true,
      host: "192-168-1-6.0123456789abcdef0123456789abcdef.plex.direct",
      port: 32400,
    }],
  }]);
  const serialized = JSON.stringify({ created, linked });
  assert.equal(serialized.includes("account-token-xyz"), false);
  assert.equal(serialized.includes("server-token-1"), false);
  const internal = JSON.stringify([...((store as unknown as { pending: Map<string, unknown> }).pending.values())]);
  assert.equal(internal.includes("account-token-xyz"), false);
  assert.equal(internal.includes("server-token-1"), true);
  assert.ok(plex.calls.filter((call) => call.operation === "user" || call.operation === "resources").every((call) => call.token === "account-token-xyz"));
});

test("a restricted Plex account makes every server ineligible", async () => {
  const plex = await fakePlexTv();
  plex.linked = true;
  plex.restricted = true;
  const store = new PlexSignInStore({ transportFactory: () => plex.transport });
  const created = await store.create(authority(), { purpose: "create" });
  const answer = await store.poll(authority(), created.handle);
  assert.equal(answer.state, "linked");
  assert.ok(answer.resources!.length > 0);
  for (const resource of answer.resources!) {
    assert.equal(resource.eligible, false);
    assert.equal(resource.reason, "restricted");
  }
});

test("concurrent Plex polls share one upstream request and handles are session-bound", async () => {
  const plex = await fakePlexTv();
  const store = new PlexSignInStore({ transportFactory: () => plex.transport });
  const created = await store.create(authority(), { purpose: "create" });
  await Promise.all([store.poll(authority(), created.handle), store.poll(authority(), created.handle)]);
  assert.equal(plex.calls.filter((call) => call.operation === "pollPin").length, 1);
  await assert.rejects(store.poll(authority("usr_other"), created.handle), { code: "invalid-input" });
  await assert.rejects(store.poll(authority("usr_admin", "other-secret"), created.handle), { code: "invalid-input" });
});

test("one Plex poll leaving early does not fail the other poll sharing its request", async () => {
  const plex = await fakePlexTv();
  const base = plex.transport;
  const transport: MediaServerTransport<PlexTvOperationArgs> = {
    ...base,
    requestJson: (async (operation: keyof PlexTvOperationArgs, args: never, token?: string, signal?: AbortSignal) => {
      if (operation !== "pollPin") return base.requestJson(operation, args, token, signal);
      plex.calls.push({ operation });
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new MediaServerError("cancelled", "left")), { once: true });
      });
    }) as MediaServerTransport<PlexTvOperationArgs>["requestJson"],
  };
  const store = new PlexSignInStore({ transportFactory: () => transport });
  const created = await store.create(authority(), { purpose: "create" });
  const leaving = new AbortController();
  const first = store.poll(authority(), created.handle, leaving.signal);
  const second = store.poll(authority(), created.handle);
  leaving.abort();
  await assert.rejects(first, { code: "cancelled" });
  assert.deepEqual(await second, { state: "pending" });
});

test("Plex sign-ins expire, are single-use and are capacity-limited before network work", async () => {
  let now = 1_000;
  const plex = await fakePlexTv();
  const store = new PlexSignInStore({ clock: () => now, transportFactory: () => plex.transport });
  const expiring = await store.create(authority("usr_one"), { purpose: "create" });
  now += 15 * 60_000;
  assert.deepEqual(await store.poll(authority("usr_one"), expiring.handle), { state: "expired" });
  await assert.rejects(store.poll(authority("usr_one"), expiring.handle), { code: "invalid-input" });

  now += 1;
  plex.linked = true;
  const single = await store.create(authority("usr_two"), { purpose: "create" });
  await store.poll(authority("usr_two"), single.handle);
  store.consume(authority("usr_two"), single.handle, { purpose: "create" });
  assert.throws(() => store.linked(authority("usr_two"), single.handle), { code: "invalid-input" });

  now += 1;
  const first = await store.create(authority("usr_a"), { purpose: "create" });
  for (const id of ["usr_b", "usr_c", "usr_d"]) await store.create(authority(id), { purpose: "create" });
  const calls = plex.calls.filter((call) => call.operation === "createPin").length;
  await assert.rejects(store.create(authority("usr_e"), { purpose: "create" }), { code: "busy" });
  assert.equal(plex.calls.filter((call) => call.operation === "createPin").length, calls);
  // A reopened dialog replaces the same session's pending sign-in instead of being locked out.
  const again = await store.create(authority("usr_a"), { purpose: "create" });
  assert.notEqual(again.handle, first.handle);
  await assert.rejects(store.poll(authority("usr_a"), first.handle), { code: "invalid-input" });
});

test("development mode keeps an http Plex connection and points plex.tv at the override", async () => {
  const resources = [{
    name: "Dev Plex",
    provides: "server",
    owned: true,
    productVersion: "1.2.3",
    clientIdentifier: "machine-1",
    accessToken: "dev-server-token",
    connections: [
      { protocol: "http", address: "127.0.0.1", port: 32500, uri: "http://127.0.0.1:32500", local: true, relay: false },
      { protocol: "http", address: "10.0.0.2", port: 32400, uri: "http://10.0.0.2:32400", local: true, relay: true },
      { protocol: "https", address: "media.example", port: 443, uri: "https://media.example", local: false, relay: false },
      {
        protocol: "https",
        address: "192.168.1.5",
        port: 32400,
        uri: "https://192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct:32400",
        local: true,
        relay: false,
      },
    ],
  }];
  const transport: MediaServerTransport<PlexTvOperationArgs> = {
    requestJson: async (operation) => {
      if (operation === "createPin") return { id: 1001, code: "abcdefghijabcdefghijabcde", expiresIn: 900 };
      if (operation === "pollPin") return { id: 1001, code: "abcdefghijabcdefghijabcde", expiresIn: 900, authToken: "dev-account-token" };
      if (operation === "user") return { id: 4242, uuid: "dev", username: "dev-owner", restricted: false, home: false, homeAdmin: false };
      if (operation === "resources") return resources;
      throw new Error("unexpected operation");
    },
    requestOriginal: async () => { throw new Error("unused"); },
    requestArtwork: async () => { throw new Error("unused"); },
    requestAsset: async () => { throw new Error("unused"); },
    noteRateLimit: () => undefined,
    close: async () => undefined,
  };
  const active = readPlexDevOverrides({
    NODE_ENV: "development",
    PLEX_DEV_PLEXTV_URL: "http://127.0.0.1:32510",
    PLEX_DEV_ALLOW_HTTP: "1",
  });
  const seen: MediaServerTransportConfig[] = [];
  const store = new PlexSignInStore({
    dev: active,
    clock: () => 5_000,
    transportFactory: (config) => { seen.push(config); return transport; },
  });
  const created = await store.create(authority(), { purpose: "create" });
  assert.deepEqual(seen[0], { baseUrl: "http://127.0.0.1:32510", allowLan: false, allowLoopback: true, deviceId: seen[0]!.deviceId });
  const linked = await store.poll(authority(), created.handle);
  assert.equal(linked.state, "linked");
  assert.deepEqual(linked.resources![0]!.connections, [
    { index: 0, local: true, host: "127.0.0.1", port: 32500 },
    { index: 3, local: true, host: "192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct", port: 32400 },
  ]);

  for (const nodeEnv of ["production", undefined, "test"] as const) {
    const env: NodeJS.ProcessEnv = { PLEX_DEV_PLEXTV_URL: "http://127.0.0.1:32510", PLEX_DEV_ALLOW_HTTP: "1" };
    if (nodeEnv !== undefined) env.NODE_ENV = nodeEnv;
    const inactive = readPlexDevOverrides(env);
    const plain: MediaServerTransportConfig[] = [];
    const off = new PlexSignInStore({
      dev: inactive,
      clock: () => 5_000,
      transportFactory: (config) => { plain.push(config); return transport; },
    });
    const again = await off.create(authority(), { purpose: "create" });
    assert.equal(plain[0]!.baseUrl, "https://plex.tv");
    assert.equal(plain[0]!.allowLoopback, false);
    assert.equal(plain[0]!.allowLan, false);
    const view = await off.poll(authority(), again.handle);
    assert.deepEqual(view.resources![0]!.connections, [
      { index: 3, local: true, host: "192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct", port: 32400 },
    ]);
  }
});

test("a Plex reauthentication shows only the connection's own server", async () => {
  const plex = await fakePlexTv();
  plex.linked = true;
  const store = new PlexSignInStore({ clock: () => 10_000, transportFactory: () => plex.transport });
  const created = await store.create(authority(), {
    purpose: "reauthenticate", connectionId: "mconn_1", generation: 0, serverId: "c4d897a54ae56f03ff1df40a859799914883b0fd",
  });
  const view = await store.poll(authority(), created.handle);
  assert.equal(view.state, "linked");
  assert.deepEqual(view.resources?.map((resource) => resource.name), ["Home"]);
});

test("a pending Plex sign-in belongs to the session that started it, not to the whole account", async () => {
  const plex = await fakePlexTv();
  const store = new PlexSignInStore({ transportFactory: () => plex.transport });
  const tab = (session: string) => ({ ...authority(), session });
  const first = await store.create(tab("sid-one"), { purpose: "create" });
  const second = await store.create(tab("sid-two"), { purpose: "create" });
  // The other device's sign-in did not replace this one, and neither session can read the other's.
  assert.deepEqual(await store.poll(tab("sid-one"), first.handle), { state: "pending" });
  assert.deepEqual(await store.poll(tab("sid-two"), second.handle), { state: "pending" });
  await assert.rejects(store.poll(tab("sid-two"), first.handle), { code: "invalid-input" });
  await assert.rejects(store.poll(tab("sid-one"), second.handle), { code: "invalid-input" });
  await assert.rejects(store.poll(authority(), first.handle), { code: "invalid-input" });
});
