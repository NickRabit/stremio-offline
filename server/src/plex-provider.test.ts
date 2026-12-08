import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createPlexProvider } from "./plex-provider.js";
import type { MediaServerTransport } from "./media-server-security.js";
import { MediaServerError } from "./media-server-types.js";
import type { PlexOperationArgs } from "./plex-vocabulary.js";

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(new URL(`./test-fixtures/plex/${name}.json`, import.meta.url), "utf8")) as unknown;

const transport = (handler: (operation: keyof PlexOperationArgs, token?: string) => Promise<unknown>): MediaServerTransport<PlexOperationArgs> => ({
  requestJson: async (operation, _args, token) => handler(operation, token),
  requestOriginal: async () => { throw new Error("unused"); },
  requestArtwork: async () => { throw new Error("unused"); },
  requestAsset: async () => { throw new Error("unused"); },
  noteRateLimit: () => undefined,
  close: async () => undefined,
});

test("Plex identity parses the machine identifier and enforces the version floor", async () => {
  const valid = await fixture("identity") as { MediaContainer: Record<string, unknown> };
  for (const [version, accepted] of [
    ["1.43.3.10860", false],
    ["1.43.3.10861", true],
    ["1.43.6.11212-fa660d0cd", true],
  ] as const) {
    const provider = createPlexProvider(transport(async () => ({
      MediaContainer: { ...valid.MediaContainer, version },
    })));
    if (accepted) {
      assert.deepEqual(await provider.verifyIdentity(), {
        serverId: "c4d897a54ae56f03ff1df40a859799914883b0fd",
        version,
      });
    } else {
      await assert.rejects(provider.verifyIdentity(), { code: "unsupported-policy", message: "The Plex Media Server is too old." });
    }
  }
  for (const version of [undefined, "", "1.43.3", "1.43.3.x", "1.43.3.10861-extra-"]) {
    const provider = createPlexProvider(transport(async () => ({
      MediaContainer: { ...valid.MediaContainer, version },
    })));
    await assert.rejects(provider.verifyIdentity(), { code: "invalid-response" }, String(version));
  }
});

test("Plex adoptToken checks the identity before any token-bearing request", async () => {
  const identity = await fixture("identity");
  const calls: Array<{ operation: keyof PlexOperationArgs; token?: string }> = [];
  const provider = createPlexProvider(transport(async (operation, token) => {
    calls.push({ operation, ...(token === undefined ? {} : { token }) });
    return identity;
  }));
  await assert.rejects(provider.adoptToken!("server-token", {
    serverId: "different",
    accountId: "12345678",
  }), { code: "identity-changed" });
  assert.deepEqual(calls, [{ operation: "identity" }]);
});

test("Plex ownership proof accepts owner-only access and refuses open or rejected access", async () => {
  const identity = await fixture("identity");
  const good = createPlexProvider(transport(async (operation, token) => {
    if (operation === "identity") return identity;
    if (operation === "ownerProbe" && token !== undefined) return {};
    throw new MediaServerError("authentication-required", "missing");
  }));
  assert.deepEqual(await good.adoptToken!("server-token", {
    serverId: "c4d897a54ae56f03ff1df40a859799914883b0fd",
    accountId: "12345678",
  }), {
    serverId: "c4d897a54ae56f03ff1df40a859799914883b0fd",
    accountId: "12345678",
    token: "server-token",
  });

  const open = createPlexProvider(transport(async (operation) => {
    if (operation === "identity") return identity;
    return {};
  }));
  await assert.rejects(open.adoptToken!("server-token", {
    serverId: "c4d897a54ae56f03ff1df40a859799914883b0fd",
    accountId: "12345678",
  }), { code: "unsupported-policy", message: "The Plex server lets this address in without sign-in." });

  for (const code of ["authentication-required", "forbidden"] as const) {
    const rejected = createPlexProvider(transport(async (operation) => {
      if (operation === "identity") return identity;
      throw new MediaServerError(code, "rejected", code === "authentication-required" ? 401 : 403);
    }));
    await assert.rejects(rejected.adoptToken!("server-token", {
      serverId: "c4d897a54ae56f03ff1df40a859799914883b0fd",
      accountId: "12345678",
    }), { code: "authentication-required" });
  }
});

test("Plex ownership proof passes a failed no-token probe through instead of calling it open access", async () => {
  const identity = await fixture("identity");
  for (const code of ["unavailable", "timeout", "rate-limited", "busy", "cancelled", "not-found"] as const) {
    const provider = createPlexProvider(transport(async (operation, token) => {
      if (operation === "identity") return identity;
      if (operation === "ownerProbe" && token !== undefined) return {};
      throw new MediaServerError(code, "transient");
    }));
    await assert.rejects(provider.currentAccount("server-token", "12345678"), { code }, code);
  }
  const unreadable = createPlexProvider(transport(async (operation, token) => {
    if (operation === "identity") return identity;
    if (operation === "ownerProbe" && token !== undefined) return {};
    throw new MediaServerError("invalid-response", "not JSON");
  }));
  await assert.rejects(unreadable.currentAccount("server-token", "12345678"), { code: "unsupported-policy" });
});

test("Plex library discovery maps movie and show sections and drops everything else", async () => {
  const sections = await fixture("sections");
  const provider = createPlexProvider(transport(async () => sections));
  const libraries = await provider.listLibraries("server-token", "12345678");
  assert.deepEqual(libraries, [
    { id: "2", name: "Shows", type: "series", uuid: "747db8b9-7370-4dfa-a86d-fde13d67cf7a" },
    { id: "1", name: "Films", type: "movie", uuid: "c07adaeb-12cf-4fa0-9127-576cd6a378f2" },
  ]);
  assert.equal(JSON.stringify(libraries).includes("Location"), false);
  assert.equal(JSON.stringify(libraries).includes("/data/"), false);

  const withoutUuid = structuredClone(sections) as { MediaContainer: { Directory: Array<Record<string, unknown>> } };
  delete withoutUuid.MediaContainer.Directory[1]!.uuid;
  const dropped = createPlexProvider(transport(async () => withoutUuid));
  assert.deepEqual((await dropped.listLibraries("server-token", "12345678")).map((library) => library.id), ["2"]);
});
