import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PlexSignInStore } from "./plex-sign-in.js";
import type { MediaServerTransport } from "./media-server-security.js";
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
