import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MediaServerManager, type MediaServerAuthority } from "./media-server-manager.js";
import { MediaServerSecrets } from "./media-server-secrets.js";
import { openRemoteContent, remoteSecretStamp, sealRemoteContent, type RemoteContentRef } from "./media-server-reference.js";
import type { MediaServerTransport } from "./media-server-security.js";
import { MEDIA_SERVER_CAPABILITIES, MediaServerError } from "./media-server-types.js";
import type { UserRecord } from "./users.js";
import { emptyUserData } from "./users.js";
import { Store } from "./store.js";
import type { PlexTvOperationArgs } from "./plex-vocabulary.js";

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(new URL(`./test-fixtures/plex/${name}.json`, import.meta.url), "utf8")) as unknown;

const admin: UserRecord = {
  id: "usr_00000001",
  username: "admin",
  passwordHash: "scrypt$aa$bb",
  secret: "admin-secret",
  role: "admin",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
};
const member: UserRecord = {
  ...admin,
  id: "usr_00000002",
  username: "member",
  secret: "member-secret",
  role: "user",
};
const authority = (user = admin): MediaServerAuthority => ({ actor: { id: user.id, secret: user.secret }, assertCurrent: () => undefined });

interface FakePlexServer {
  identity: { MediaContainer: Record<string, unknown> };
  sections: { MediaContainer: { Directory: Array<Record<string, unknown>> } };
  ownerTokenFailure?: 401 | 403;
  requests: Array<{ operation: string; token?: string }>;
  originalRequests: Array<{ path?: string }>;
  transport: MediaServerTransport;
}

const fakeServer = async (): Promise<FakePlexServer> => {
  const state: FakePlexServer = {
    identity: await fixture("identity") as FakePlexServer["identity"],
    sections: await fixture("sections") as FakePlexServer["sections"],
    requests: [],
    originalRequests: [],
    transport: undefined as never,
  };
  const films = await fixture("films-all");
  const movieDetail = await fixture("movie-detail");
  const episodes = await fixture("shows-episodes");
  state.transport = {
    requestJson: async (operation, args, token) => {
      state.requests.push({ operation: String(operation), ...(token === undefined ? {} : { token }) });
      if (operation as string === "identity") return structuredClone(state.identity);
      if (operation as string === "ownerProbe") {
        if (token === undefined) throw new MediaServerError("authentication-required", "denied", 401);
        if (state.ownerTokenFailure) {
          throw new MediaServerError(state.ownerTokenFailure === 401 ? "authentication-required" : "forbidden", "denied", state.ownerTokenFailure);
        }
        return {};
      }
      if (operation as string === "sections") return structuredClone(state.sections);
      if (operation as string === "sectionAll") {
        const input = args as { type?: number };
        if (input.type === 1) return structuredClone(films);
        if (input.type === 4) return structuredClone(episodes);
        return {
          MediaContainer: {
            size: 0,
            totalSize: 0,
            offset: 0,
            librarySectionID: 1,
            librarySectionUUID: "c07adaeb-12cf-4fa0-9127-576cd6a378f2",
            Metadata: [],
          },
        };
      }
      if (operation as string === "metadata" && (args as { ratingKey?: string }).ratingKey === "2") {
        return structuredClone(movieDetail);
      }
      throw new Error("unexpected Plex server operation");
    },
    requestOriginal: async (request) => {
      state.originalRequests.push(structuredClone(request));
      return new Response("video", { status: 200, headers: { "content-type": "video/mp4" } });
    },
    requestArtwork: async () => { throw new Error("unused"); },
    requestAsset: async () => { throw new Error("unused"); },
    noteRateLimit: () => undefined,
    close: async () => undefined,
  };
  return state;
};

interface FakeTv {
  linked: boolean;
  resources: Array<Record<string, unknown>>;
  transport: MediaServerTransport<PlexTvOperationArgs>;
}

const fakeTv = async (): Promise<FakeTv> => {
  const state: FakeTv = {
    linked: true,
    resources: await fixture("resources") as Array<Record<string, unknown>>,
    transport: undefined as never,
  };
  const pinPending = await fixture("pin-pending");
  const pinLinked = await fixture("pin-linked");
  const user = await fixture("user");
  state.transport = {
    requestJson: async (operation) => {
      if (operation === "createPin") return structuredClone(pinPending);
      if (operation === "pollPin") return structuredClone(state.linked ? pinLinked : pinPending);
      if (operation === "user") return structuredClone(user);
      if (operation === "resources") return structuredClone(state.resources);
      throw new Error("unexpected plex.tv operation");
    },
    requestOriginal: async () => { throw new Error("unused"); },
    requestArtwork: async () => { throw new Error("unused"); },
    requestAsset: async () => { throw new Error("unused"); },
    noteRateLimit: () => undefined,
    close: async () => undefined,
  };
  return state;
};

const setup = async (options: { plexReady?: boolean; clock?: () => number } = {}) => {
  const dir = await mkdtemp(path.join(tmpdir(), "plex-manager-"));
  const users = [admin, member];
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: [],
    settings: {},
    defaultsInstalled: true,
    users,
    userData: Object.fromEntries(users.map((user) => [user.id, emptyUserData()])),
    libraries: [],
  }));
  const keyFile = path.join(dir, "secret.key");
  await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  const store = new Store(dir, dir);
  await store.load();
  const vault = new MediaServerSecrets(path.join(dir, "vault"), keyFile);
  const server = await fakeServer();
  const tv = await fakeTv();
  const manager = new MediaServerManager(store, vault, {
    transportFactory: () => server.transport,
    plexTvTransportFactory: () => tv.transport,
    networkStartIntervalMs: 0,
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.plexReady === true
      ? { capabilities: (kind) => kind === "plex"
        ? { ...MEDIA_SERVER_CAPABILITIES.plex, ready: true }
        : MEDIA_SERVER_CAPABILITIES[kind] }
      : {}),
  });
  await manager.initialize();
  return {
    dir, store, vault, server, tv, manager,
    close: async () => {
      await manager.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
};

const linkedPin = async (manager: MediaServerManager, purpose: "create" | "reauthenticate", connectionId?: string) => {
  const pin = await manager.createPlexPin(authority(), {
    purpose,
    ...(connectionId === undefined ? {} : { connectionId }),
  });
  const status = await manager.pollPlexPin(authority(), pin.handle) as { state: string };
  assert.equal(status.state, "linked");
  return pin.handle;
};

test("Plex create stores only the eligible resource token and the verified identity", async () => {
  const harness = await setup();
  try {
    const kinds = (await harness.manager.listConnections(authority())).kinds;
    assert.deepEqual(kinds.find((entry) => entry.kind === "plex"), {
      kind: "plex",
      offered: true,
      upstreamSignOut: false,
      browseModes: ["titles"],
      sorts: ["name", "added"],
    });
    const pin = await linkedPin(harness.manager, "create");
    await assert.rejects(harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false, baseUrl: "https://evil",
    }), { code: "invalid-input" });
    const created = await harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    });
    assert.equal(created.provider, "plex");
    assert.equal(created.serverId, "c4d897a54ae56f03ff1df40a859799914883b0fd");
    assert.equal(created.accountId, "12345678");
    assert.equal(created.baseUrl, "https://192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct:32400");
    const stored = harness.store.mediaConnections()[0]!;
    assert.equal(stored.provider, "plex");
    const token = await harness.vault.get({
      connectionId: stored.id, provider: "plex", serverId: stored.serverId, accountId: stored.accountId,
    }, stored.secretRef!);
    assert.equal(token, "server-token-1");
    await assert.rejects(harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    }), { code: "invalid-input" });
  } finally {
    await harness.close();
  }
});

test("Plex create refuses an identity mismatch before sending the resource token", async () => {
  const harness = await setup();
  try {
    const pin = await linkedPin(harness.manager, "create");
    harness.server.identity.MediaContainer.machineIdentifier = "different-server";
    const before = harness.server.requests.length;
    await assert.rejects(harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    }), { code: "identity-changed" });
    assert.equal(harness.store.mediaConnections().length, 0);
    assert.equal(harness.server.requests.slice(before).every((request) => request.token === undefined), true);
  } finally {
    await harness.close();
  }
});

test("Plex reauthentication checks account, identity and the recorded generation", async () => {
  const harness = await setup();
  try {
    const firstPin = await linkedPin(harness.manager, "create");
    const created = await harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin: firstPin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    });
    const reauthPin = await linkedPin(harness.manager, "reauthenticate", created.id);
    const reauthenticated = await harness.manager.reauthenticate(authority(), created.id, { pin: reauthPin, connection: 0 });
    assert.equal(reauthenticated.generation, created.generation + 1);
    assert.equal(reauthenticated.serverId, created.serverId);
    assert.equal(reauthenticated.accountId, created.accountId);

    await harness.manager.patchConnection(authority(), created.id, { enabled: false });
    await harness.manager.patchConnection(authority(), created.id, { enabled: true });
    const stalePin = await linkedPin(harness.manager, "reauthenticate", created.id);
    await harness.manager.patchConnection(authority(), created.id, { enabled: false });
    await harness.manager.patchConnection(authority(), created.id, { enabled: true });
    await assert.rejects(harness.manager.reauthenticate(authority(), created.id, { pin: stalePin, connection: 0 }), { code: "stale-generation" });

    harness.tv.linked = false;
    const pendingChange = await harness.manager.createPlexPin(authority(), { purpose: "reauthenticate", connectionId: created.id });
    harness.tv.resources[0]!.clientIdentifier = "changed-server";
    harness.tv.linked = true;
    await harness.manager.pollPlexPin(authority(), pendingChange.handle);
    const changedPin = pendingChange.handle;
    await assert.rejects(harness.manager.reauthenticate(authority(), created.id, { pin: changedPin, connection: 0 }), { code: "identity-changed" });
  } finally {
    await harness.close();
  }
});

test("Plex attachment keeps its section UUID and readiness keeps members out", async () => {
  const harness = await setup();
  try {
    const pin = await linkedPin(harness.manager, "create");
    const connection = await harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    });
    const discovered = await harness.manager.discoverLibraries(authority(), connection.id);
    const library = await harness.manager.attachLibrary(authority(), connection.id, { remoteId: "1" });
    assert.equal(harness.store.remoteLibraries()[0]!.remoteUuid, "c07adaeb-12cf-4fa0-9127-576cd6a378f2");
    assert.equal(library.remoteUuid, "c07adaeb-12cf-4fa0-9127-576cd6a378f2");
    assert.equal((await harness.manager.visibleLibraries(authority(member))).length, 0);

    harness.server.sections.MediaContainer.Directory.find((section) => section.key === "1")!.uuid = "11111111-1111-4111-8111-111111111111";
    const replaced = await harness.manager.discoverLibraries(authority(), connection.id);
    assert.equal(discovered.find((item) => item.id === "1")!.uuid, "c07adaeb-12cf-4fa0-9127-576cd6a378f2");
    assert.equal(replaced.find((item) => item.id === "1")!.uuid, "11111111-1111-4111-8111-111111111111");
    const replacement = await harness.manager.attachLibrary(authority(), connection.id, { remoteId: "1" });
    assert.notEqual(replacement.id, library.id, "the same key with a new UUID is a replacement, not already attached");
  } finally {
    await harness.close();
  }
});

test("a granted member browses, opens, lists versions and fetches a Plex original with its validated path", async () => {
  const harness = await setup({ plexReady: true });
  try {
    const pin = await linkedPin(harness.manager, "create");
    const connection = await harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    });
    const library = await harness.manager.attachLibrary(authority(), connection.id, { remoteId: "1" });
    await harness.manager.patchLibrary(authority(), library.id, { allowedUsers: [member.id] });

    const browse = await harness.manager.browseDirectory(authority(member), library.id, { limit: "10" });
    assert.deepEqual(browse.items.map((item) => item.id), ["1", "2"]);
    const detail = await harness.manager.itemDetail(authority(member), library.id, "2");
    assert.equal(detail.item.name, "Test Movie One (2020)");
    const versions = await harness.manager.itemVersions(authority(member), library.id, "2");
    assert.deepEqual(versions.versions.map((version) => version.id), ["3"]);

    const stored = harness.store.mediaConnections().find((candidate) => candidate.id === connection.id)!;
    const sealed = sealRemoteContent({
      provider: "plex",
      serverId: stored.serverId,
      accountId: stored.accountId,
      itemId: "2",
      connectionId: stored.id,
      libraryId: library.id,
      generation: stored.generation,
      mediaSourceId: "3",
      owner: {
        userId: member.id,
        sid: `${member.id}-plex-read`,
        expiresAt: Date.now() + 3_600_000,
        secretStamp: remoteSecretStamp(member.secret),
      },
    });
    const ref = openRemoteContent(sealed)!;
    const response = await harness.manager.openOriginal(authority(member), ref, { method: "GET" });
    await response.body?.cancel();
    assert.equal(response.status, 200);
    assert.equal(harness.server.originalRequests.at(-1)!.path, "/library/parts/3/1796682542/file.mkv");
    const download = {
      schemaVersion: 1,
      ownerUserId: member.id,
      connectionId: stored.id,
      libraryId: library.id,
      generation: stored.generation,
      provider: "plex",
      serverId: stored.serverId,
      accountId: stored.accountId,
      itemId: "2",
      mediaSourceId: "3",
    } as const;
    assert.equal(await harness.manager.remoteVersionStamp(authority(member), download), "1796682542:335288");
    // A resume names the revision it began on; a replaced file is refused rather than spliced.
    const resumed = await harness.manager.openDownloadOriginal(authority(member), { ...download, versionStamp: "1796682542:335288" }, { method: "GET", range: "bytes=10-" });
    await resumed.body?.cancel();
    const before = harness.server.originalRequests.length;
    await assert.rejects(
      harness.manager.openDownloadOriginal(authority(member), { ...download, versionStamp: "1700000000:335288" }, { method: "GET", range: "bytes=10-" }),
      { code: "invalid-response" },
    );
    assert.equal(harness.server.originalRequests.length, before, "no bytes of the replaced file are read");
  } finally {
    await harness.close();
  }
});

test("a Plex ownership refusal marks the connection for reauthentication", async () => {
  const harness = await setup();
  try {
    const pin = await linkedPin(harness.manager, "create");
    const connection = await harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    });
    harness.server.ownerTokenFailure = 403;
    await assert.rejects(harness.manager.discoverLibraries(authority(), connection.id), { code: "authentication-required" });
    const listed = await harness.manager.listConnections(authority());
    assert.equal(listed.connections.find((item) => item.id === connection.id)!.status, "reauthentication-required");
  } finally {
    await harness.close();
  }
});

test("a Plex guard proof failure in the next period invalidates content and refuses cached reads", async () => {
  let now = Date.now();
  const harness = await setup({ plexReady: true, clock: () => now });
  try {
    const pin = await linkedPin(harness.manager, "create");
    const connection = await harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    });
    const library = await harness.manager.attachLibrary(authority(), connection.id, { remoteId: "1" });
    await harness.manager.itemVersions(authority(), library.id, "2");
    const stored = harness.store.mediaConnections().find((candidate) => candidate.id === connection.id)!;
    const ref = openRemoteContent(sealRemoteContent({
      provider: "plex",
      serverId: stored.serverId,
      accountId: stored.accountId,
      itemId: "2",
      connectionId: stored.id,
      libraryId: library.id,
      generation: stored.generation,
      mediaSourceId: "3",
      owner: {
        userId: admin.id,
        sid: `${admin.id}-fresh-guard`,
        expiresAt: Date.now() + 3_600_000,
        secretStamp: remoteSecretStamp(admin.secret),
      },
    }))!;
    const invalidated: string[] = [];
    harness.manager.setContentInvalidator(async (scope) => {
      if (scope.connectionId !== undefined) invalidated.push(scope.connectionId);
    });

    harness.server.ownerTokenFailure = 403;
    // Guards share the 30-second session window; the next period proves the account again.
    now += 31_000;
    await assert.rejects(harness.manager.revalidateOriginal(authority(), ref), { code: "authentication-required" });
    assert.deepEqual(invalidated, [connection.id]);
    assert.equal((await harness.manager.listConnections(authority())).connections
      .find((item) => item.id === connection.id)?.status, "reauthentication-required");
    await assert.rejects(harness.manager.itemVersions(authority(), library.id, "2"), { code: "authentication-required" });
  } finally {
    await harness.close();
  }
});

test("a Plex library preview asks for the titles listing Plex supports", async () => {
  const harness = await setup({ plexReady: true });
  try {
    const pin = await linkedPin(harness.manager, "create");
    const connection = await harness.manager.createPlexConnection(authority(), {
      provider: "plex", pin, resource: 0, connection: 0, allowLan: false, allowLoopback: false,
    });
    const library = await harness.manager.attachLibrary(authority(), connection.id, { remoteId: "1" });
    const preview = await harness.manager.previewDirectory(authority(), library.id);
    assert.ok(preview.posters.length > 0, "the films' own posters draw the fan");
  } finally {
    await harness.close();
  }
});
