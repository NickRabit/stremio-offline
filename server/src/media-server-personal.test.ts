import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MediaResources, ResourceError } from "./media-resources.js";
import { MediaServerIndex } from "./media-server-index.js";
import { MediaServerManager, type MediaServerAuthority } from "./media-server-manager.js";
import { MediaServerPersonal, remoteTitleOf } from "./media-server-personal.js";
import type { MediaServerProvider, ProviderItem, RemoteAccountPolicy } from "./media-server-provider.js";
import { MediaServerSecrets } from "./media-server-secrets.js";
import type { MediaServerTransport } from "./media-server-security.js";
import { MEDIA_SERVER_CAPABILITIES, MediaServerError, remoteProgressKey, type MediaServerKind } from "./media-server-types.js";
import { Store } from "./store.js";
import { emptyUserData, type UserRecord } from "./users.js";
import { isEpisodeWatched, isFilmWatched, watchedItemKey } from "./watch-history.js";

const ADA = "usr_00000001";
const BOB = "usr_00000002";

const account = (over: Partial<UserRecord> & Pick<UserRecord, "id" | "username">): UserRecord => ({
  passwordHash: "scrypt$aa$bb", secret: `secret-${over.id}`, role: "user",
  createdAt: "2026-01-01T00:00:00.000Z", permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0, ...over,
});
const admin = account({ id: ADA, username: "ada", role: "admin" });
const bob = account({ id: BOB, username: "bob" });

const movie = (id: string, name = `Movie ${id}`): ProviderItem => ({ id, name, type: "movie", providerIds: {} });

class FakeServer {
  serverId = "server-1";
  accountId = "account-1";
  policy: RemoteAccountPolicy = { disabled: false, mediaPlayback: true, allFolders: true, folderIds: [], hasAdditionalRestrictions: false };
  libraries: Array<{ id: string; name: string; type: "movie"; uuid?: string }> = [{ id: "remote-1", name: "Films", type: "movie" }];
  detailOf: Record<string, ProviderItem> = {
    m1: movie("m1", "Alien"),
    s1: { id: "s1", name: "Show", type: "series", providerIds: {} },
    // Rows whose provider names a title the catalogue knows, and two episodes of one show.
    tm: { id: "tm", name: "Alien", type: "movie", providerIds: { imdb: "tt0078748" } },
    tm2: { id: "tm2", name: "Another film", type: "movie", providerIds: { tmdb: "348" } },
    ts: { id: "ts", name: "Show", type: "series", providerIds: { imdb: "tt0903747" } },
    te1: { id: "te1", name: "Show · One", type: "episode", seriesId: "ts", season: 1, episode: 1, providerIds: {} },
    te2: { id: "te2", name: "Show · Two", type: "episode", seriesId: "ts", season: 1, episode: 2, providerIds: {} },
    ue1: { id: "ue1", name: "Show · One", type: "episode", seriesId: "s1", season: 1, episode: 1, providerIds: {} },
    ue2: { id: "ue2", name: "Show · Two", type: "episode", seriesId: "s1", season: 1, episode: 2, providerIds: {} },
  };
  ancestorsOf: Record<string, string[]> = {
    m1: ["remote-1"], s1: ["remote-1"], tm: ["remote-1"], tm2: ["remote-1"], ts: ["remote-1"],
    te1: ["remote-1", "ts"], te2: ["remote-1", "ts"],
    ue1: ["remote-1", "s1"], ue2: ["remote-1", "s1"],
  };
  versionsOf: Record<string, Array<{ id: string; name?: string }>> = { m1: [{ id: "v1", name: "1080p" }, { id: "v2", name: "720p" }] };
  /** Every provider operation that ran, for the assertions about the shared window. */
  calls: string[] = [];
}

const provider = (server: FakeServer): MediaServerProvider => {
  const run = async (operation: string) => { server.calls.push(operation); };
  return {
    verifyIdentity: async () => { await run("info"); return { serverId: server.serverId, version: "1" }; },
    authenticate: async () => { await run("login"); return { serverId: server.serverId, accountId: server.accountId, token: "token-1" }; },
    logout: async () => { await run("logout"); },
    currentAccount: async () => { await run("user"); return { accountId: server.accountId, policy: structuredClone(server.policy) }; },
    listLibraries: async () => { await run("views"); return structuredClone(server.libraries); },
    pageItems: async () => { throw new MediaServerError("not-found", "unused"); },
    pageDirectory: async () => { throw new MediaServerError("not-found", "unused"); },
    findByProviderIds: async () => { throw new MediaServerError("not-found", "unused"); },
    detail: async (_t, _a, itemId) => { await run("detail"); const item = server.detailOf[itemId]; if (!item) throw new MediaServerError("not-found", "missing"); return structuredClone(item); },
    inLibrary: async (_t, _a, itemId, library) => {
      await run("ancestors");
      return (server.ancestorsOf[itemId] ?? []).includes(library.remoteId);
    },
    versions: async (_t, _a, itemId) => { await run("versions"); return structuredClone(server.versionsOf[itemId] ?? []); },
    playbackInfo: async () => { throw new MediaServerError("invalid-input", "unused"); },
    reportPlayback: async () => { await run("reportPlayback"); throw new MediaServerError("invalid-input", "unused"); },
  };
};
const transport: MediaServerTransport = {
  requestJson: async () => { throw new Error("unused"); },
  requestAsset: async () => { throw new Error("unused asset transport"); },
  requestArtwork: async () => { throw new Error("unused artwork transport"); },
  requestOriginal: async () => { throw new Error("unused"); },
  noteRateLimit: () => undefined,
  close: async () => undefined,
};

interface Harness {
  dir: string;
  store: Store;
  manager: MediaServerManager;
  personal: MediaServerPersonal;
  server: FakeServer;
  libraryId: string;
  /** The same library attached over the other provider, so one rule can be read twice. */
  embyLibraryId: string;
  connectionId: string;
  admin: MediaServerAuthority;
  bob: MediaServerAuthority;
  loseAccess(): void;
  injectBeforeUpdate(mutate: (state: Mutable) => void): void;
  reload(): Promise<Store>;
  close(): Promise<void>;
}

interface Mutable {
  users?: UserRecord[];
  userData?: Record<string, { prefs?: Record<string, unknown>; remoteMedia?: Record<string, unknown> }>;
  mediaConnections?: Array<{ id: string; enabled: boolean; generation: number }>;
  remoteLibraries?: Array<{ id: string; allowedUsers: string[] }>;
}

interface MountOptions {
  provider?: MediaServerKind;
  remoteUuid?: string;
}

const mount = async (options: MountOptions = {}): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "media-personal-"));
  const users = [admin, bob];
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3, addons: [], settings: {}, defaultsInstalled: true, users,
    userData: Object.fromEntries(users.map((user) => [user.id, emptyUserData()])), libraries: [],
  }));
  const keyFile = path.join(dir, "secret.key");
  await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  const store = new Store(dir, dir);
  await store.load();
  const server = new FakeServer();
  server.libraries = [{
    id: "remote-1",
    name: "Films",
    type: "movie",
    ...(options.remoteUuid === undefined ? {} : { uuid: options.remoteUuid }),
  }];
  const manager = new MediaServerManager(store, new MediaServerSecrets(path.join(dir, "vault"), keyFile), {
    providerFactory: () => provider(server), transportFactory: (_kind) => transport, index: new MediaServerIndex(),
    networkStartIntervalMs: 0,
    capabilities: (kind) => kind === "plex" ? { ...MEDIA_SERVER_CAPABILITIES.plex, ready: true } : MEDIA_SERVER_CAPABILITIES[kind],
  });
  await manager.initialize();
  let revoked = false;
  const authority = (user: UserRecord): MediaServerAuthority => ({
    actor: { id: user.id, secret: user.secret },
    assertCurrent: () => { if (revoked) throw new ResourceError(401, "AUTH_REQUIRED"); },
  });
  const adminAuthority = authority(admin);
  const connection = await manager.createConnection(adminAuthority, {
    provider: options.provider ?? "jellyfin", name: "Home", baseUrl: "http://media.example", allowLan: false, allowLoopback: false,
    username: "reader", password: "reader-password",
  });
  const library = await manager.attachLibrary(adminAuthority, connection.id, { remoteId: "remote-1" });
  const embyConnection = await manager.createConnection(adminAuthority, {
    provider: "emby", name: "Home Emby", baseUrl: "http://emby.example", allowLan: false, allowLoopback: false,
    username: "reader", password: "reader-password",
  });
  const embyLibrary = await manager.attachLibrary(adminAuthority, embyConnection.id, { remoteId: "remote-1" });
  const personal = new MediaServerPersonal(store, manager);
  return {
    dir, store, manager, personal, server, libraryId: library.id, embyLibraryId: embyLibrary.id, connectionId: connection.id,
    admin: adminAuthority, bob: authority(bob),
    loseAccess: () => { revoked = true; },
    injectBeforeUpdate: (mutate) => {
      const real = store.update.bind(store);
      (store as unknown as { update(fn: (state: unknown) => void): Promise<void> }).update = (fn) => real((state) => { mutate(state as unknown as Mutable); fn(state); });
    },
    reload: async () => { const fresh = new Store(dir, dir); await fresh.load(); return fresh; },
    close: async () => { await manager.close(); await rm(dir, { recursive: true, force: true }); },
  };
};

/** Forget one connection's cached session facts so the next confirmation re-reads the policy. */
const forgetSession = (h: Harness): void => {
  (h.manager as unknown as { runtimes: Map<string, unknown> }).runtimes.delete(h.connectionId);
};

/** How many times one provider operation has run, for the assertions about the shared window. */
const providerCalls = (h: Harness, operation: string): number =>
  h.server.calls.filter((call) => call === operation).length;

/** Forget the manager's own short metadata window, so the next read really goes upstream. */
const forgetMetadata = (h: Harness): void => {
  (h.manager as unknown as { metadata: Map<string, unknown> }).metadata.clear();
};

/** How many times the manager was asked for a row, which is what the show cache short-circuits. */
const countDetails = (h: Harness): (() => number) => {
  const real = h.manager.itemDetail.bind(h.manager);
  let reads = 0;
  (h.manager as unknown as { itemDetail: typeof real }).itemDetail = (...args) => { reads += 1; return real(...args); };
  return () => reads;
};

/** The stored record of one item, as the state holds it. */
const recordOf = (h: Harness, itemId: string, userId = ADA): Record<string, unknown> | undefined =>
  Object.values((h.store.userData(userId).remoteMedia ?? {}) as Record<string, Record<string, unknown>>)
    .find((row) => row.itemId === itemId);

const withHarness = async (run: (harness: Harness) => Promise<void>, options: MountOptions = {}) => {
  const harness = await mount(options);
  try { await run(harness); } finally { await harness.close(); }
};

const withPlexReady = async (run: () => Promise<void>): Promise<void> => {
  const capabilities = MEDIA_SERVER_CAPABILITIES.plex as { ready: boolean };
  capabilities.ready = true;
  try {
    await run();
  } finally {
    capabilities.ready = false;
  }
};

test("the title a provider row names reads like the catalogue's own identity", () => {
  assert.deepEqual(remoteTitleOf("movie", { imdb: "tt0078748", tmdb: "348" }), { type: "movie", id: "tt0078748" }, "an IMDb id wins");
  assert.deepEqual(remoteTitleOf("series", { tmdb: "1399" }), { type: "series", id: "tmdb:1399" }, "a numeric TMDb id becomes the tmdb form");
  assert.deepEqual(remoteTitleOf("movie", { imdb: "tt0078748".padEnd(80, "0") }), undefined, "an id beyond the stored bound is no title");
  assert.equal(remoteTitleOf("movie", { tvdb: "12345" }), undefined, "a TVDb id alone is not one");
  assert.equal(remoteTitleOf("movie", { imdb: "nope", tmdb: "12a" }), undefined);
  assert.equal(remoteTitleOf("series", {}), undefined);
});

/** The same rule over both providers the one code path serves. */
const providers = ["jellyfin", "emby"] as const;

test("a movie write stores the title its provider ids name", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "tm", { favorite: true });
      assert.deepEqual(recordOf(harness, "tm")?.title, { type: "movie", id: "tt0078748" }, provider);
      await harness.personal.patch(harness.admin, libraryId, "tm2", { favorite: true });
      assert.deepEqual(recordOf(harness, "tm2")?.title, { type: "movie", id: "tmdb:348" });
      // The card the lists draw carries the identity, so it merges with the same title's rows.
      const cards = await harness.personal.cards(harness.admin, { filter: "favorites" });
      assert.deepEqual(cards.items.find((card) => card.itemId === "tm")?.identity, { type: "movie", id: "tt0078748" }, provider);
    });
  }
});

test("a favourite alone keeps the time of the last play", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { position: 42, duration: 120 });
    const played = recordOf(harness, "tm")?.updatedAt;
    assert.ok(played);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A title dropped after this play would come back in Continue watching if a favourite
    // counted as a newer play.
    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { favorite: true });
    assert.equal(recordOf(harness, "tm")?.updatedAt, played);
    assert.equal(recordOf(harness, "tm")?.favorite, true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { position: 60, duration: 120 });
    assert.notEqual(recordOf(harness, "tm")?.updatedAt, played);
  });
});

test("an episode write stores its show's title, one parent read for the whole show", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      const reads = countDetails(harness);
      await harness.personal.patch(harness.admin, libraryId, "te1", { position: 10, duration: 100 });
      assert.deepEqual(recordOf(harness, "te1")?.title, { type: "series", id: "tt0903747" }, provider);
      const afterFirst = reads();
      assert.equal(afterFirst, 2, "the episode's own row and its show's");

      await harness.personal.patch(harness.admin, libraryId, "te2", { position: 10, duration: 100 });
      assert.deepEqual(recordOf(harness, "te2")?.title, { type: "series", id: "tt0903747" });
      assert.equal(reads(), afterFirst + 1, "the show was remembered, so only the second episode's own row was read");
    });
  }
});

test("unknown-provider personal rows survive map-wide writes and overflow eviction", async () => {
  await withHarness(async (harness) => {
    const unknownKey = "future-provider-row";
    const unknown = {
      key: unknownKey,
      provider: "future",
      serverId: "server-future",
      accountId: "account-future",
      itemId: "item-future",
      remoteLibraryId: "library-future",
      type: "movie",
      name: "Future",
      title: { type: "movie", id: "tt0078748" },
      position: 55,
      duration: 120,
      favorite: true,
      watched: false,
      updatedAt: "2026-01-01T00:00:00.000Z",
      futureField: { preserved: true },
    };
    await harness.store.update((state) => {
      state.userData![ADA]!.remoteMedia = { [unknownKey]: structuredClone(unknown) };
    });

    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { favorite: true });
    harness.personal.clearTitleFavorites(harness.store.userData(ADA), "movie:tt0078748");
    await harness.personal.forgetTitlePositions(ADA, new Set(["movie:tt0078748"]));
    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { position: 42, duration: 120, favorite: false });

    const map: Record<string, unknown> = structuredClone(harness.store.userData(ADA).remoteMedia ?? {});
    for (let index = Object.keys(map).length; index < 1000; index += 1) {
      const key = `evictable-${index}`;
      map[key] = {
        key, provider: "jellyfin", serverId: `server-${index}`, accountId: "account", itemId: `item-${index}`,
        remoteLibraryId: "remote-1", type: "movie", name: `Movie ${index}`, position: 0, duration: 100,
        favorite: false, watched: false, updatedAt: "2025-01-01T00:00:00.000Z",
      };
    }
    map.incoming = {
      key: "incoming", provider: "jellyfin", serverId: "server-incoming", accountId: "account", itemId: "item-incoming",
      remoteLibraryId: "remote-1", type: "movie", name: "Incoming", position: 0, duration: 100,
      favorite: false, watched: false, updatedAt: "2026-01-01T00:00:00.000Z",
    };
    (harness.personal as unknown as { enforceBound(map: Record<string, unknown>, key: string): void }).enforceBound(map, "incoming");

    assert.equal(Object.keys(map).length, 1000);
    assert.deepEqual(map[unknownKey], unknown);
    assert.deepEqual(harness.store.userData(ADA).remoteMedia?.[unknownKey], unknown);
  });
});

test("a failing parent read keeps the previous title and the write still lands", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "te1", { position: 10, duration: 100 });
    assert.deepEqual(recordOf(harness, "te1")?.title, { type: "series", id: "tt0903747" });

    delete harness.server.detailOf.ts;
    forgetMetadata(harness);
    const patched = await harness.personal.patch(harness.admin, harness.libraryId, "te1", { position: 20, duration: 100 });

    assert.equal(patched.position, 20, "the position landed");
    assert.deepEqual(recordOf(harness, "te1")?.title, { type: "series", id: "tt0903747" }, "and the title it already had stayed");
  });
});

test("a malformed title is dropped, so it stands for nothing", async () => {
  await withHarness(async (harness) => {
    const state = await harness.personal.patch(harness.admin, harness.libraryId, "tm", { favorite: true });
    for (const junk of [{ type: "movie", id: "tvdb:1" }, { type: "channel", id: "tt123" }, { type: "movie" }, "tt123", null]) {
      await harness.store.update((data) => {
        const map = data.userData![ADA]!.remoteMedia as Record<string, Record<string, unknown>>;
        map[state.key]!.title = junk;
        map[state.key]!.favorite = false;
      });
      assert.equal((await harness.personal.read(harness.admin, harness.libraryId, "tm")).favorite, false, JSON.stringify(junk));
    }
  });
});

test("an episode whose own flag is off can still remove the star it shows through its show", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "te2", { position: 10, duration: 100, final: true });
      await harness.personal.patch(harness.admin, libraryId, "te1", { favorite: true });
      assert.equal(recordOf(harness, "te2")?.favorite, false, "the episode's own flag stays off");
      assert.equal((await harness.personal.read(harness.admin, libraryId, "te2")).favorite, true, "it shows the show's star");

      const state = await harness.personal.patch(harness.admin, libraryId, "te2", { favorite: false });
      assert.equal(state.favorite, false, provider);
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist!), [], "the show's star is gone");
      assert.equal((await harness.personal.read(harness.admin, libraryId, "te1")).favorite, false);
    });
  }
});

test("an untitled show keeps one star on the show across its episodes", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "ue1", { favorite: true });

      assert.equal(recordOf(harness, "s1")?.favorite, true, provider);
      assert.equal(recordOf(harness, "ue1"), undefined);
      assert.equal(recordOf(harness, "ue2"), undefined);
      assert.equal((await harness.personal.read(harness.admin, libraryId, "ue2")).favorite, true);
      assert.equal((await harness.personal.read(harness.admin, libraryId, "s1")).favorite, true);
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist ?? {}), []);
      const cards = await harness.personal.cards(harness.admin, { filter: "favorites" });
      assert.deepEqual(cards.items.map(({ itemId, itemType }) => ({ itemId, itemType })), [{ itemId: "s1", itemType: "series" }]);

      await harness.personal.patch(harness.admin, libraryId, "ue2", { favorite: false });
      assert.equal(recordOf(harness, "s1")?.favorite, false);
      assert.equal(recordOf(harness, "ue1"), undefined);
      assert.equal(recordOf(harness, "ue2"), undefined);
      assert.equal((await harness.personal.read(harness.admin, libraryId, "ue1")).favorite, false);
      assert.equal((await harness.personal.read(harness.admin, libraryId, "s1")).favorite, false);
    });
  }
});

test("an old episode star is shared, removable from another episode, and replaced by one show star", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "ue1", { position: 10, duration: 100, final: true });
      await harness.personal.patch(harness.admin, libraryId, "ue2", { position: 20, duration: 100, final: true });
      await harness.store.update((state) => {
        const map = state.userData![ADA]!.remoteMedia as Record<string, Record<string, unknown>>;
        const first = Object.values(map).find((row) => row.itemId === "ue1")!;
        first.favorite = true;
      });

      assert.equal((await harness.personal.read(harness.admin, libraryId, "ue2")).favorite, true, provider);
      const listed = await harness.personal.list(harness.admin);
      const secondKey = recordOf(harness, "ue2")!.key;
      assert.equal(listed.find((state) => state.key === secondKey)?.favorite, true);
      assert.equal((await harness.personal.patch(harness.admin, libraryId, "ue2", { position: 30, duration: 100 })).favorite, true);

      await harness.personal.patch(harness.admin, libraryId, "ue2", { favorite: false });
      assert.equal(recordOf(harness, "ue1")?.favorite, false);
      assert.equal(recordOf(harness, "ue2")?.favorite, false);
      assert.equal(recordOf(harness, "s1"), undefined);

      await harness.personal.patch(harness.admin, libraryId, "ue2", { favorite: true });
      assert.equal(recordOf(harness, "s1")?.favorite, true);
      assert.equal(recordOf(harness, "ue1")?.favorite, false);
      assert.equal(recordOf(harness, "ue2")?.favorite, false);
      const cards = await harness.personal.cards(harness.admin, { filter: "favorites" });
      assert.deepEqual(cards.items.map(({ itemId, itemType }) => ({ itemId, itemType })), [{ itemId: "s1", itemType: "series" }]);
    });
  }
});

test("a favourite with playback fields keeps the fields on the episode and the star on an untitled show", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "ue1", { favorite: true, position: 42, duration: 120 });
      assert.equal(recordOf(harness, "s1")?.favorite, true, provider);
      assert.equal(recordOf(harness, "ue1")?.favorite, false);
      assert.deepEqual(
        { position: recordOf(harness, "ue1")?.position, duration: recordOf(harness, "ue1")?.duration },
        { position: 42, duration: 120 },
      );
    });
  }
});

test("a failed show read leaves an untitled show's star on the episode and shared with its siblings", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      delete harness.server.detailOf.s1;
      forgetMetadata(harness);
      await harness.personal.patch(harness.admin, libraryId, "ue1", { favorite: true });
      assert.equal(recordOf(harness, "ue1")?.favorite, true, provider);
      assert.equal(recordOf(harness, "s1"), undefined);
      assert.equal((await harness.personal.read(harness.admin, libraryId, "ue2")).favorite, true);
    });
  }
});

test("an untitled show's star stays within its own connection and account", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [BOB] });
    await harness.personal.patch(harness.admin, harness.libraryId, "ue1", { favorite: true });
    assert.equal((await harness.personal.read(harness.bob, harness.libraryId, "ue2")).favorite, false);

    await harness.personal.patch(harness.admin, harness.embyLibraryId, "ue1", { favorite: true });
    await harness.personal.patch(harness.bob, harness.libraryId, "ue1", { favorite: true });
    await harness.personal.patch(harness.admin, harness.libraryId, "ue2", { favorite: false });

    assert.equal(recordOf(harness, "s1")?.favorite, false);
    assert.equal(recordOf(harness, "s1", BOB)?.favorite, true);
    assert.equal((await harness.personal.read(harness.admin, harness.libraryId, "ue2")).favorite, false);
    assert.equal((await harness.personal.read(harness.admin, harness.embyLibraryId, "ue2")).favorite, true);
    assert.equal((await harness.personal.read(harness.bob, harness.libraryId, "ue2")).favorite, true);
  });
});

test("a titled show keeps its existing episode star and its untitled sibling records read starred", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "te1", { favorite: true });
      assert.equal(recordOf(harness, "te1")?.favorite, true, provider);
      assert.equal(recordOf(harness, "ts"), undefined);
      assert.equal((await harness.personal.read(harness.admin, libraryId, "te2")).favorite, true);
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist ?? {}), ["series:tt0903747"]);
    });
  }
});

test("an untitled show's shared star waits once as one favourite and its withdrawal replaces it", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      const connectionId = harness.store.remoteLibraries().find((library) => library.id === libraryId)!.connectionId;
      await harness.store.update((state) => {
        state.mediaConnections!.find((connection) => connection.id === connectionId)!.marksFrom = ADA;
      });
      const waiting = () => harness.personal.unsent(ADA, harness.store.mediaConnections().find((connection) => connection.id === connectionId)!);
      await harness.personal.patch(harness.admin, libraryId, "ue1", { favorite: true });
      assert.deepEqual(waiting().map(({ mark, itemId, on }) => ({ mark, itemId, on })), [{ mark: "favorite", itemId: "s1", on: true }], provider);

      await harness.personal.patch(harness.admin, libraryId, "ue2", { favorite: false });
      assert.deepEqual(waiting().map(({ mark, itemId, on }) => ({ mark, itemId, on })), [{ mark: "favorite", itemId: "s1", on: false }]);
    });
  }
});

test("an untitled show's star becomes the title's star when the show gains an id", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "ue1", { favorite: true });
      assert.equal(recordOf(harness, "s1")?.favorite, true, provider);
      harness.server.detailOf.s1 = { ...harness.server.detailOf.s1!, providerIds: { imdb: "tt0090605" } };
      forgetMetadata(harness);

      await harness.personal.cards(harness.admin, { filter: "favorites" });
      await harness.personal.titleBackfill;
      assert.deepEqual(recordOf(harness, "s1")?.title, { type: "series", id: "tt0090605" });
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist ?? {}), ["series:tt0090605"]);
    });
  }
});

test("a retitled show keeps its star as the title's star", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "ue1", { favorite: true });
      const item = { ...harness.server.detailOf.s1!, providerIds: { imdb: "tt0090605" } };
      await harness.personal.retitle({ provider, serverId: harness.server.serverId, item });
      assert.deepEqual(recordOf(harness, "s1")?.title, { type: "series", id: "tt0090605" });

      await harness.personal.cards(harness.admin, { filter: "favorites" });
      await harness.personal.titleBackfill;
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist ?? {}), ["series:tt0090605"]);
    });
  }
});

test("a known title in the watchlist stars an otherwise unknown remote item", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.store.update((state) => {
        state.userData![ADA]!.watchlist = {
          "movie:tt0078748": { type: "movie", id: "tt0078748", name: "Alien", addedAt: "2026-01-01T00:00:00.000Z" },
        };
      });
      assert.equal((await harness.personal.read(harness.admin, libraryId, "tm")).favorite, true, provider);
    });
  }
});

test("a show identified differently today neither shows nor clears the star of its former title", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "te1", { position: 10, duration: 100, final: true });
      harness.server.detailOf.ts = { ...harness.server.detailOf.ts!, providerIds: { imdb: "tt0090605" } };
      forgetMetadata(harness);
      await harness.store.update((state) => {
        state.userData![ADA]!.watchlist = {
          "series:tt0903747": { type: "series", id: "tt0903747", name: "Former", addedAt: "2026-01-01T00:00:00.000Z" },
        };
      });
      assert.equal((await harness.personal.read(harness.admin, libraryId, "ts")).favorite, false, provider);
      await harness.personal.patch(harness.admin, libraryId, "ts", { favorite: true });
      assert.equal((await harness.personal.patch(harness.admin, libraryId, "ts", { favorite: false })).favorite, false);
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist ?? {}), ["series:tt0903747"]);
    });
  }
});

test("an episode without a record can put off the star of the show's former title", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "te1", { favorite: true });
      harness.server.detailOf.ts = { ...harness.server.detailOf.ts!, providerIds: { imdb: "tt0090605" } };
      forgetMetadata(harness);
      (harness.personal as unknown as { seriesTitles: Map<string, unknown> }).seriesTitles.clear();
      assert.equal((await harness.personal.read(harness.admin, libraryId, "te2")).favorite, true, provider);
      await harness.personal.patch(harness.admin, libraryId, "te2", { favorite: false });
      assert.equal((await harness.personal.read(harness.admin, libraryId, "te2")).favorite, false);
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist ?? {}), ["series:tt0903747"]);
    });
  }
});

test("clearing a title's star also clears untitled records of the same show", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "ue1", { position: 10, duration: 100 });
      await harness.personal.patch(harness.admin, libraryId, "ue2", { position: 20, duration: 100 });
      await harness.store.update((state) => {
        const map = state.userData![ADA]!.remoteMedia as Record<string, Record<string, unknown>>;
        Object.values(map).find((row) => row.itemId === "ue1")!.title = { type: "series", id: "tt0090605" };
        Object.values(map).find((row) => row.itemId === "ue2")!.favorite = true;
      });

      await harness.store.update((state) => harness.personal.clearTitleFavorites(state.userData![ADA]!, "series:tt0090605"));
      assert.equal(recordOf(harness, "ue2")?.favorite, false, provider);
    });
  }
});

test("a remote star is the title's star, and the title's star reads on every record of it", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "te1", { favorite: true, position: 10, duration: 100 });
      const watchlist = harness.store.userData(ADA).watchlist as Record<string, { type: string; id: string; name: string }>;
      assert.deepEqual(Object.keys(watchlist), ["series:tt0903747"], provider);
      assert.deepEqual(
        { type: watchlist["series:tt0903747"]!.type, id: watchlist["series:tt0903747"]!.id, name: watchlist["series:tt0903747"]!.name },
        { type: "series", id: "tt0903747", name: "Show" },
        "the entry is the show's own, named by the parent row",
      );
      // The other episode of the same show is the same star, without a second entry.
      await harness.personal.patch(harness.admin, libraryId, "te2", { favorite: true, position: 10, duration: 100 });
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist!), ["series:tt0903747"]);
      assert.equal((await harness.personal.read(harness.admin, libraryId, "te2")).favorite, true);

      // Unstarring one version is unstarring the title: every record of it loses the flag.
      await harness.personal.patch(harness.admin, libraryId, "te1", { favorite: false });
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist!), []);
      assert.equal(recordOf(harness, "te2")?.favorite, false, "the other episode's own flag cleared with it");
      assert.equal((await harness.personal.read(harness.admin, libraryId, "te2")).favorite, false);
    });
  }
});

test("unstarring a remote title clears the library copies starred for it, and nothing else", async () => {
  await withHarness(async (harness) => {
    const titled = new MediaServerPersonal(harness.store, harness.manager, async () =>
      (path) => path === "lib_00000001/Show" ? "series:tt0903747" : path === "lib_00000001/Other" ? "movie:tt1" : undefined);
    await titled.patch(harness.admin, harness.libraryId, "te1", { favorite: true, position: 10, duration: 100 });
    await harness.store.update((state) => {
      const data = state.userData![ADA]! as { favorites?: string[] };
      data.favorites = ["lib_00000001/Show", "lib_00000001/Other", "lib_00000001/Loose.mkv"];
    });

    await titled.patch(harness.admin, harness.libraryId, "te1", { favorite: false });
    assert.deepEqual(harness.store.userData(ADA).favorites, ["lib_00000001/Other", "lib_00000001/Loose.mkv"]);
    assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist!), []);
  });
});

test("a record stored before titles were is given its title once, in the background", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "tm", { position: 60, duration: 600 });
      await harness.personal.patch(harness.admin, libraryId, "te1", { position: 60, duration: 600 });
      // As an older build stored them: no title on either record, and a star of its own on one.
      await harness.store.update((state) => {
        const map = state.userData![ADA]!.remoteMedia as Record<string, Record<string, unknown>>;
        for (const row of Object.values(map)) { delete row.title; if (row.itemId === "tm") row.favorite = true; }
      });
      const reads = countDetails(harness);

      const first = await harness.personal.cards(harness.admin, { filter: "resume" });
      assert.equal(first.items.some((card) => card.identity !== undefined), false, "the list is not held up by the read");
      await harness.personal.titleBackfill;
      assert.deepEqual(recordOf(harness, "tm")?.title, { type: "movie", id: "tt0078748" }, provider);
      assert.deepEqual(recordOf(harness, "te1")?.title, { type: "series", id: "tt0903747" }, "an episode stands for its show");
      assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist ?? {}), ["movie:tt0078748"], "the old star becomes the title's star");

      const second = await harness.personal.cards(harness.admin, { filter: "resume" });
      assert.deepEqual(second.items.map((card) => card.identity).filter(Boolean).length, 2, "the next list draws both titles");
      const after = reads();
      await harness.personal.cards(harness.admin, { filter: "resume" });
      assert.equal(reads(), after, "an item is asked about once");
    });
  }
});

test("a remote star given before stars were the title's becomes the title's star", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { favorite: true });
    // As an older build left it: the record starred and titled, the title not starred.
    await harness.store.update((state) => { (state.userData![ADA] as { watchlist?: unknown }).watchlist = {}; });

    await harness.personal.cards(harness.admin, { filter: "favorites" });
    await harness.personal.titleBackfill;
    assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist ?? {}), ["movie:tt0078748"]);
  });
});

test("a starred title is left out of the favourite cards before they are paged", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { favorite: true });
    await harness.personal.patch(harness.admin, harness.libraryId, "tm2", { favorite: true });

    const all = await harness.personal.cards(harness.admin, { filter: "favorites", limit: 1 });
    assert.equal(all.total, 2, "both stars are cards of their own until the title is drawn elsewhere");
    const filtered = await harness.personal.cards(harness.admin, { filter: "favorites", excludeTitles: new Set(["movie:tt0078748"]) });
    assert.deepEqual(filtered.items.map((card) => card.itemId), ["tm2"]);
    assert.equal(filtered.total, 1, "and the count is the filtered one");
  });
});

test("forgetting a title zeroes only the positions that stand for it", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { position: 30, duration: 100, favorite: true, watched: true });
    await harness.personal.patch(harness.admin, harness.libraryId, "te1", { position: 10, duration: 100 });
    await harness.personal.patch(harness.admin, harness.libraryId, "te2", { position: 20, duration: 100 });

    await harness.personal.forgetTitlePositions(ADA, new Set(["movie:tt0078748"]));
    assert.equal(recordOf(harness, "tm")?.position, 0, "the film's own position went");
    assert.equal(recordOf(harness, "tm")?.favorite, true, "its star stayed");
    assert.equal(recordOf(harness, "tm")?.watched, true, "and so did its watched flag");
    assert.equal(recordOf(harness, "te1")?.position, 10, "another title is untouched");

    await harness.personal.forgetTitlePositions(ADA, new Set(["series:tt0903747:1:2"]));
    assert.equal(recordOf(harness, "te2")?.position, 0, "the exact episode went");
    assert.equal(recordOf(harness, "te1")?.position, 10, "and the other episode of the show kept its place");
    // A title that is not stored at all, and an empty set, are both no-ops.
    await harness.personal.forgetTitlePositions(ADA, new Set(["movie:tt0000000"]));
    await harness.personal.forgetTitlePositions(ADA, new Set());
    assert.equal(recordOf(harness, "tm2"), undefined);
    assert.equal(recordOf(harness, "te1")?.position, 10);
  });
});

test("an unseen remote item reads as the default row with its derived key", async () => {
  await withHarness(async (harness) => {
    const state = await harness.personal.read(harness.admin, harness.libraryId, "m1");
    assert.match(state.key, /^remote:[0-9a-f]{64}$/);
    assert.deepEqual({ position: state.position, duration: state.duration, favorite: state.favorite, watched: state.watched }, { position: 0, duration: 0, favorite: false, watched: false });
  });
});

test("Plex progress is library-namespaced while Jellyfin state keeps its existing key", async () => {
  const remoteUuid = "11111111-1111-4111-8111-111111111111";
  await withHarness(async (harness) => {
    await withPlexReady(async () => {
      harness.server.detailOf["m1"] = { ...movie("m1", "Alien"), plexGuid: "plex://movie/5d776b59ad5437001f79c6f8" };
      const state = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
      const stored = recordOf(harness, "m1")!;
      const expected = remoteProgressKey({
        provider: "plex",
        serverId: harness.server.serverId,
        accountId: harness.server.accountId,
        itemId: "m1",
        libraryNamespace: remoteUuid,
      });
      assert.equal(state.key, expected);
      assert.equal(stored.key, expected);
      assert.equal(stored.libraryUuid, remoteUuid);
      assert.equal(stored.remoteGuid, "plex://movie/5d776b59ad5437001f79c6f8");
      assert.equal((await harness.personal.read(harness.admin, harness.libraryId, "m1")).position, 12);
      const cards = await harness.personal.cards(harness.admin, { filter: "resume" });
      assert.equal(JSON.stringify(cards).includes("plex://movie/"), false);
    });
  }, { provider: "plex", remoteUuid });

  await withHarness(async (harness) => {
    const state = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const stored = recordOf(harness, "m1")!;
    const expected = remoteProgressKey({
      provider: "jellyfin",
      serverId: harness.server.serverId,
      accountId: harness.server.accountId,
      itemId: "m1",
    });
    assert.equal(state.key, expected);
    assert.equal(stored.key, expected);
    assert.equal("libraryUuid" in stored, false);
  });
});

test("a reused Plex rating key keeps the old section's history invisible and retained", async () => {
  const uuidA = "11111111-1111-4111-8111-111111111111";
  const uuidB = "22222222-2222-4222-8222-222222222222";
  await withHarness(async (harness) => {
    await withPlexReady(async () => {
      const old = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
      const oldRow = recordOf(harness, "m1")!;
      await harness.manager.deleteLibrary(harness.admin, harness.libraryId);

      harness.server.libraries[0]!.uuid = uuidB;
      const replacement = await harness.manager.attachLibrary(harness.admin, harness.connectionId, { remoteId: "remote-1" });
      assert.deepEqual(replacement.allowedUsers, []);
      const current = await harness.personal.patch(harness.admin, replacement.id, "m1", { position: 30, duration: 100 });

      assert.notEqual(current.key, old.key);
      const rows = Object.values((harness.store.userData(ADA).remoteMedia ?? {}) as Record<string, Record<string, unknown>>);
      assert.equal(rows.length, 2);
      assert.equal(typeof rows.find((row) => row.key === old.key)?.orphanedAt, "string");
      assert.equal(current.key, remoteProgressKey({
        provider: "plex",
        serverId: harness.server.serverId,
        accountId: harness.server.accountId,
        itemId: "m1",
        libraryNamespace: uuidB,
      }));
      assert.equal((await harness.personal.read(harness.admin, replacement.id, "m1")).position, 30);

      const cards = await harness.personal.cards(harness.admin, { filter: "resume", onHome: true });
      assert.equal(cards.total, 1);
      assert.deepEqual(cards.items.map((card) => [card.key, card.itemId]), [[current.key, "m1"]]);
      assert.equal(oldRow.libraryUuid, uuidA);
    });
  }, { provider: "plex", remoteUuid: uuidA });
});

test("favourite and watched persist; a picked version must be a current ordinary file", async () => {
  await withHarness(async (harness) => {
    const patched = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100, favorite: true, watched: false, mediaSourceId: "v1" });
    assert.equal(patched.position, 12);
    assert.equal(patched.favorite, true);
    assert.equal(patched.mediaSourceId, "v1");
    const again = await harness.personal.read(harness.admin, harness.libraryId, "m1");
    assert.deepEqual(again, patched);
    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m1", { mediaSourceId: "v9" }), { code: "not-found" });
  });
});

test("marking a film watched here takes over from the status chosen before it", async () => {
  const chosen = (key: string, ids: string[]) => ({ [key]: { status: "planned", updatedAt: "2026-01-01T00:00:00.000Z", ids } });
  const film = chosen("movie:tmdb:348", ["tmdb:348", "tt0078748"]);
  const others = { ...chosen("movie:tt9999999", ["tt9999999"]), ...chosen("series:tt0078748", ["tt0078748"]) };
  await withHarness(async (harness) => {
    const give = (titleStatus: Record<string, unknown>) => harness.store.update((state) => {
      state.userData = { ...(state.userData ?? {}), [ADA]: { ...harness.store.userData(ADA), titleStatus } };
    });
    const held = () => harness.store.userData(ADA).titleStatus;
    const mark = (patch: Record<string, unknown>) => harness.personal.patch(harness.admin, harness.libraryId, "tm", patch);
    await give({ ...film, ...others });
    await mark({ favorite: true });
    await mark({ position: 10, duration: 100, final: true });
    assert.deepEqual(held(), { ...film, ...others }, "neither a star nor a position is a mark");
    await mark({ watched: true });
    assert.deepEqual(held(), others, "only this film's own status goes, under any of its ids");

    await give(film);
    await mark({ watched: true });
    assert.deepEqual(held(), film, "a mark that changes nothing keeps a status chosen since");
    await mark({ watched: false });
    assert.deepEqual(held(), film, "and so does taking the mark off");

    const show = chosen("series:tt0903747", ["tt0903747"]);
    await give(show);
    assert.equal((await harness.personal.patch(harness.admin, harness.libraryId, "te1", { watched: true })).watched, true);
    assert.deepEqual(held(), show, "one episode does not decide about its show");
  });
});

test("a film's mark finds a status chosen under an id the film was only later known by", async () => {
  await withHarness(async (harness) => {
    await harness.store.update((state) => {
      state.userData = { ...(state.userData ?? {}), [ADA]: { ...harness.store.userData(ADA),
        titleStatus: { "movie:tmdb:348": { status: "planned", updatedAt: "2026-01-01T00:00:00.000Z", ids: ["tmdb:348"] } } } };
    });
    const paired = new MediaServerPersonal(harness.store, harness.manager, undefined, (_type, id) => id === "tt0078748" ? [id, "tmdb:348"] : [id]);
    await paired.patch(harness.admin, harness.libraryId, "tm", { watched: true });
    assert.deepEqual(harness.store.userData(ADA).titleStatus, {});
  });
});

test("repeated local progress over one item costs the provider nothing inside the shared window", async () => {
  await withHarness(async (harness) => {
    const first = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 10, duration: 100, mediaSourceId: "v1" });
    assert.equal(first.position, 10);
    const read = { detail: providerCalls(harness, "detail"), versions: providerCalls(harness, "versions") };
    assert.equal(read.detail, 1, "the write's own preflight reads the row once");
    assert.equal(read.versions, 1, "and the picked version once");

    const second = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 20, duration: 100, mediaSourceId: "v1" });
    assert.equal(second.position, 20, "the second save still lands");
    assert.equal(providerCalls(harness, "detail"), read.detail, "the row comes from the shared window");
    assert.equal(providerCalls(harness, "versions"), read.versions, "and so does the version list");
    assert.equal((await harness.personal.read(harness.admin, harness.libraryId, "m1")).position, 20, "the account's own state is read locally");
    assert.equal(providerCalls(harness, "detail"), read.detail);
    assert.equal(JSON.stringify(harness.store.userData(ADA).remoteMedia).includes('"position":20'), true, "and the write landed in the state");
  });
});

test("offline remote progress keeps resume in the account state without replaying a player report", async () => {
  await withHarness(async (harness) => {
    const at = new Date(Date.now() - 60_000);
    const progressKey = remoteProgressKey({
      provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "m1",
    });
    const answers = await harness.personal.applyOfflineProgress(harness.admin, [{
      id: "offline-1", libraryId: harness.libraryId, itemId: "m1", progressKey,
      position: 120, duration: 600, at,
    }]);

    assert.deepEqual(answers, [{ id: "offline-1", outcome: "applied" }]);
    assert.equal(recordOf(harness, "m1")?.position, 120);
    assert.equal(recordOf(harness, "m1")?.updatedAt, at.toISOString());
    assert.equal(recordOf(harness, "m1")?.unsent, undefined);
    assert.deepEqual(harness.store.userData(ADA).progress, {}, "the generic account progress stays independent");
    assert.equal(providerCalls(harness, "reportPlayback"), 0, "an expired playback session is never replayed");
    assert.equal(providerCalls(harness, "detail"), 1, "the live item proves its binding once");
  });
});

test("offline remote progress is idempotent and refuses a position an online write has replaced", async () => {
  await withHarness(async (harness) => {
    const progressKey = remoteProgressKey({
      provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "m1",
    });
    const event = (id: string, position: number, at: Date) => ({
      id, libraryId: harness.libraryId, itemId: "m1", progressKey, position, duration: 600, at,
    });
    const first = new Date(Date.now() - 120_000);
    assert.equal((await harness.personal.applyOfflineProgress(harness.admin, [event("one", 120, first)]))[0]!.outcome, "applied");
    assert.equal((await harness.personal.applyOfflineProgress(harness.admin, [event("one", 120, first)]))[0]!.outcome, "older");
    assert.equal((await harness.personal.applyOfflineProgress(harness.admin, [event("older", 30, new Date(first.getTime() - 1_000))]))[0]!.outcome, "older");
    assert.equal(recordOf(harness, "m1")?.position, 120);
    const reference = event("read", 120, first);
    assert.equal(harness.personal.offlinePlaces(harness.admin, [reference])[0]?.position, 120);
    assert.deepEqual(harness.personal.offlinePlaces(harness.bob, [reference]), [null]);
    assert.deepEqual(harness.personal.offlinePlaces(harness.admin, [{ ...reference, itemId: "other" }]), [null]);

    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 300, duration: 600, final: true });
    const changed = new Date(recordOf(harness, "m1")!.updatedAt as string);
    assert.equal((await harness.personal.applyOfflineProgress(harness.admin, [event("stale", 240, new Date(changed.getTime() - 1_000))]))[0]!.outcome, "older");
    assert.equal(recordOf(harness, "m1")?.position, 300, "the later online write remains");
    const clear = { ...event("clear", 0, new Date(changed.getTime() + 1_000)), duration: 0 };
    assert.equal((await harness.personal.applyOfflineProgress(harness.admin, [clear]))[0]!.outcome, "applied");
    assert.equal(recordOf(harness, "m1")?.position, 0);
    assert.equal(recordOf(harness, "m1")?.duration, 0);
  });
});

test("offline remote progress binds the live library and account and coalesces resolution for one item", async () => {
  await withHarness(async (harness) => {
    const progressKey = remoteProgressKey({
      provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "m1",
    });
    const start = Date.now() - 120_000;
    const events = Array.from({ length: 40 }, (_, index) => ({
      id: `tick-${index}`, libraryId: harness.libraryId, itemId: "m1", progressKey,
      position: 30 + index, duration: 600, at: new Date(start + index * 1_000),
    }));
    const details = countDetails(harness);
    const detail = harness.manager.itemDetail.bind(harness.manager);
    harness.manager.itemDetail = async (...args) => {
      if (args[2] === "down") throw new MediaServerError("unavailable", "Server offline");
      return detail(...args);
    };
    const answers = await harness.personal.applyOfflineProgress(harness.admin, [
      { ...events[0]!, id: "retry", itemId: "down" }, ...events,
    ]);
    assert.deepEqual(answers[0], { id: "retry", outcome: "retry" });
    assert.equal(answers.at(-1)?.outcome, "applied");
    assert.equal(recordOf(harness, "m1")?.position, 69);
    assert.equal(details(), 1, "all positions for one item share the binding proof");
    assert.equal(providerCalls(harness, "reportPlayback"), 0);

    const wrong = await harness.personal.applyOfflineProgress(harness.admin, [{
      ...events[0]!, id: "wrong-key", progressKey: `remote:${"0".repeat(64)}`,
      at: new Date(start + 50_000),
    }]);
    assert.equal(wrong[0]!.outcome, "older");
    const bob = await harness.personal.applyOfflineProgress(harness.bob, [{ ...events[0]!, id: "bob" }]);
    assert.equal(bob[0]!.outcome, "invalid", "another account cannot reach the administrator's library");
  });
});

test("offline remote progress keeps Plex's library namespace in the stable key", async () => {
  const uuid = "plex-section-a";
  await withHarness(async (harness) => {
    await withPlexReady(async () => {
      const identity = { provider: "plex" as const, serverId: "server-1", accountId: "account-1", itemId: "m1", libraryNamespace: uuid };
      const progressKey = remoteProgressKey(identity);
      const at = new Date(Date.now() - 60_000);
      const answer = await harness.personal.applyOfflineProgress(harness.admin, [{
        id: "plex", libraryId: harness.libraryId, itemId: "m1", progressKey, position: 80, duration: 600, at,
      }]);

      assert.equal(answer[0]!.outcome, "applied");
      assert.equal(recordOf(harness, "m1")?.key, progressKey);
      assert.equal(recordOf(harness, "m1")?.libraryUuid, uuid);
      const withoutLibrary = remoteProgressKey({ ...identity, libraryNamespace: "another-section" });
      const stale = await harness.personal.applyOfflineProgress(harness.admin, [{
        id: "wrong-library", libraryId: harness.libraryId, itemId: "m1", progressKey: withoutLibrary,
        position: 120, duration: 600, at: new Date(at.getTime() + 1_000),
      }]);
      assert.equal(stale[0]!.outcome, "older");
      assert.equal(recordOf(harness, "m1")?.position, 80);
    });
  }, { provider: "plex", remoteUuid: uuid });
});

test("an unchanged final media-server report flushes the deferred position before answering", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 120, duration: 3600 });
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 120, duration: 3600, final: true });

    const saved = JSON.parse(await readFile(path.join(harness.dir, "state.json"), "utf8")) as {
      userData?: Record<string, { remoteMedia?: Record<string, { itemId?: string; position?: number }> }>;
    };
    const row = Object.values(saved.userData?.[ADA]?.remoteMedia ?? {}).find((item) => item.itemId === "m1");
    assert.equal(row?.position, 120);
  });
});

test("an unchanged final media-server report answers with the failure when the disk refuses it", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 120, duration: 3600 });
    // The store's own writer refuses, so the failure has to travel through the real write path.
    const writable = harness.store as unknown as { writeState: (file: string, data: string) => Promise<void> };
    const original = writable.writeState;
    writable.writeState = async () => { throw new Error("disk unavailable"); };
    try {
      await assert.rejects(
        harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 120, duration: 3600, final: true }),
        /disk unavailable/,
      );
    } finally { writable.writeState = original; }
  });
});

test("clearing a remote position is written at once, without final", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 120, duration: 3600, final: true });
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 0, duration: 0 });

    const saved = JSON.parse(await readFile(path.join(harness.dir, "state.json"), "utf8")) as {
      userData?: Record<string, { remoteMedia?: Record<string, { itemId?: string; position?: number }> }>;
    };
    const row = Object.values(saved.userData?.[ADA]?.remoteMedia ?? {}).find((item) => item.itemId === "m1");
    assert.notEqual(row?.position, 120, "the forgotten position is not left only in memory");
  });
});

const failItemDetail = (harness: Harness, itemId: string): void => {
  const real = harness.manager.itemDetail.bind(harness.manager);
  harness.manager.itemDetail = (async (...args) => {
    if (args[2] === itemId) throw new MediaServerError("not-found", "The item is gone upstream.");
    return real(...args);
  }) as typeof harness.manager.itemDetail;
};

test("a resume row of an item gone upstream can still be cleared", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 120, duration: 3600, final: true });
    assert.equal((await harness.personal.cards(harness.admin, { filter: "resume" })).items.length, 1, "the card is drawn before");
    failItemDetail(harness, "m1");

    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 0, duration: 0, final: true });

    assert.equal(recordOf(harness, "m1")?.position, 0);
    assert.equal(recordOf(harness, "m1")?.duration, 0);
    assert.deepEqual((await harness.personal.cards(harness.admin, { filter: "resume" })).items, []);
  });
});

test("a favourite row of an item gone upstream can still be unstarred", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { favorite: true });
    assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist!), ["movie:tt0078748"]);
    assert.equal((await harness.personal.cards(harness.admin, { filter: "favorites" })).items.length, 1, "the card is drawn before");
    failItemDetail(harness, "tm");

    await harness.personal.patch(harness.admin, harness.libraryId, "tm", { favorite: false });

    assert.equal(recordOf(harness, "tm")?.favorite, false);
    assert.deepEqual(Object.keys(harness.store.userData(ADA).watchlist!), []);
    assert.deepEqual((await harness.personal.cards(harness.admin, { filter: "favorites" })).items, []);
  });
});

test("unstarring a gone-upstream episode clears every untitled record of its show", async () => {
  for (const provider of providers) {
    await withHarness(async (harness) => {
      const libraryId = provider === "jellyfin" ? harness.libraryId : harness.embyLibraryId;
      await harness.personal.patch(harness.admin, libraryId, "ue1", { position: 10, duration: 100, final: true });
      await harness.personal.patch(harness.admin, libraryId, "ue2", { position: 20, duration: 100, final: true });
      await harness.store.update((state) => {
        const map = state.userData![ADA]!.remoteMedia as Record<string, Record<string, unknown>>;
        for (const row of Object.values(map)) row.favorite = true;
      });
      failItemDetail(harness, "ue2");

      await harness.personal.patch(harness.admin, libraryId, "ue2", { favorite: false });
      assert.equal(recordOf(harness, "ue1")?.favorite, false, provider);
      assert.equal(recordOf(harness, "ue2")?.favorite, false);
      assert.equal(recordOf(harness, "s1"), undefined);
    });
  }
});

test("a gone-upstream clear that sets anything else still fails and writes nothing", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 120, duration: 3600, favorite: true, final: true });
    const before = structuredClone(recordOf(harness, "m1"));
    failItemDetail(harness, "m1");

    for (const body of [{ watched: true }, { position: 30 }, { position: 0, duration: 0, watched: true }]) {
      await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m1", body), { code: "not-found" }, JSON.stringify(body));
      assert.deepEqual(recordOf(harness, "m1"), before, JSON.stringify(body));
    }
  });
});

test("a gone-upstream clear without a stored row still fails and writes nothing", async () => {
  await withHarness(async (harness) => {
    failItemDetail(harness, "m1");

    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 0, duration: 0 }), { code: "not-found" });
    assert.deepEqual(harness.store.userData(ADA).remoteMedia ?? {}, {});
  });
});

test("a grant withdrawn while the item is read still refuses a gone-upstream clear", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [BOB] });
    await harness.personal.patch(harness.bob, harness.libraryId, "m1", { position: 120, duration: 3600 });
    const before = structuredClone(recordOf(harness, "m1", BOB));
    // The grant goes while the provider is being asked, so the first library check passed and only
    // the check after the read can refuse.
    harness.manager.itemDetail = (async () => {
      await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [] });
      throw new MediaServerError("not-found", "The item is gone upstream.");
    }) as typeof harness.manager.itemDetail;

    await assert.rejects(harness.personal.patch(harness.bob, harness.libraryId, "m1", { position: 0, duration: 0 }), { code: "not-found" });
    assert.deepEqual(recordOf(harness, "m1", BOB), before);
  });
});

test("a gone-upstream clear through one library never clears a row stored through another", async () => {
  await withHarness(async (harness) => {
    const other = await addLibraryWithRow(harness, "remote-2", "m2", 40);
    const before = structuredClone(recordOf(harness, "m2"));
    assert.equal(before?.remoteLibraryId, "remote-2");
    // Asked through the first library, the item is not in it: the same not-found an absent item gives.
    failItemDetail(harness, "m2");

    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m2", { position: 0, duration: 0, final: true }), { code: "not-found" });
    assert.deepEqual(recordOf(harness, "m2"), before);
    assert.notEqual(other.id, harness.libraryId);
  });
});

test("two concurrent watched toggles never confirm a change the disk refused", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 120, duration: 3600, final: true });
    // The first write is held until the second toggle is in, and then refused.
    const writable = harness.store as unknown as { writeState: (file: string, data: string) => Promise<void> };
    const original = writable.writeState;
    let entered!: () => void;
    const writing = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let failNext = true;
    writable.writeState = async (file, data) => {
      if (failNext) {
        failNext = false;
        entered();
        await released;
        throw new Error("disk unavailable");
      }
      await original(file, data);
    };
    try {
      const first = harness.personal.patch(harness.admin, harness.libraryId, "m1", { watched: true }).then(() => "ok", () => "failed");
      await writing;
      const second = harness.personal.patch(harness.admin, harness.libraryId, "m1", { watched: true }).then(() => "ok", () => "failed");
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
      const outcomes = await Promise.all([first, second]);
      const watched = (await harness.personal.read(harness.admin, harness.libraryId, "m1")).watched;
      assert.equal(outcomes[0], "failed");
      if (outcomes[1] === "ok") assert.equal(watched, true, "a confirmed toggle is kept");
    } finally { writable.writeState = original; }
  });
});

test("the patch body is exact and bounded", async () => {
  await withHarness(async (harness) => {
    for (const body of [{}, { position: -1 }, { position: 31_536_001 }, { duration: Number.NaN }, { favorite: "yes" }, { watched: 1 }, { key: "remote:x" }, { name: "x" }, { position: "5" }]) {
      await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m1", body), { code: "invalid-input" }, JSON.stringify(body));
    }
    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m1", { mediaSourceId: "x".repeat(513) }), { code: "invalid-input" });
  });
});

test("a series carries toggles but never progress", async () => {
  await withHarness(async (harness) => {
    const state = await harness.personal.patch(harness.admin, harness.libraryId, "s1", { favorite: true });
    assert.equal(state.favorite, true);
    assert.equal(state.position, 0);
    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "s1", { position: 5 }), { code: "invalid-input" });
    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "s1", { mediaSourceId: "v1" }), { code: "invalid-input" });
  });
});

test("with tracking off a position is ignored while a toggle still lands", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 42, duration: 100 });
    await harness.store.update((state) => {
      const data = state.userData![ADA]!;
      data.prefs = { ...data.prefs, trackProgress: false };
    });
    const patched = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 99, favorite: true });
    assert.equal(patched.position, 42, "the position is left as it was");
    assert.equal(patched.favorite, true, "the explicit toggle still lands");
  });
});

test("one account's state is never read through another's", async () => {
  await withHarness(async (harness) => {
    await assert.rejects(harness.personal.read(harness.bob, harness.libraryId, "m1"), { code: "not-found" }, "an ungranted account is refused");
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [BOB] });
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { favorite: true, position: 10 });
    const theirs = await harness.personal.read(harness.bob, harness.libraryId, "m1");
    assert.equal(theirs.favorite, false);
    assert.equal(theirs.position, 0);
    assert.equal((await harness.personal.read(harness.admin, harness.libraryId, "m1")).favorite, true);
  });
});

test("the map persists across a reload and never carries a URL or a seal", async () => {
  await withHarness(async (harness) => {
    const patched = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { favorite: true });
    const persisted = JSON.stringify(harness.store.userData(ADA).remoteMedia);
    assert.equal(persisted.includes("media-server:"), false);
    assert.equal(persisted.includes("http"), false);
    const fresh = await harness.reload();
    const reread = new MediaServerPersonal(fresh, harness.manager);
    assert.equal((await reread.read(harness.admin, harness.libraryId, "m1")).favorite, true);
    void patched;
  });
});

test("a non-local library handle is refused", async () => {
  await withHarness(async (harness) => {
    await assert.rejects(harness.personal.read(harness.admin, `rlib_${"a".repeat(32)}`, "m1"), { code: "not-found" });
  });
});

test("history survives the same verified account being reattached under a new local handle", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { favorite: true, position: 33 });
    await harness.manager.deleteLibrary(harness.admin, harness.libraryId);
    const reattached = await harness.manager.attachLibrary(harness.admin, harness.connectionId, { remoteId: "remote-1" });
    assert.notEqual(reattached.id, harness.libraryId, "a new local handle");
    const state = await harness.personal.read(harness.admin, reattached.id, "m1");
    assert.equal(state.favorite, true);
    assert.equal(state.position, 33);
  });
});

test("a queued withdrawal of the session, the secret or the grant refuses the write", async () => {
  await withHarness(async (harness) => {
    // The session is withdrawn while the request is queued, after its preflight resolved.
    harness.injectBeforeUpdate(() => harness.loseAccess());
    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m1", { favorite: true }), { status: 401 }, "a withdrawn session");
  });
});

test("a secret rotation or generation change landing before the write refuses it", async () => {
  await withHarness(async (harness) => {
    harness.injectBeforeUpdate((state) => {
      const user = state.users?.find((candidate) => candidate.id === ADA);
      if (user) user.secret = "rotated";
    });
    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m1", { favorite: true }), { status: 401 }, "the secret changed");
  });
  await withHarness(async (harness) => {
    harness.injectBeforeUpdate((state) => {
      const connection = state.mediaConnections?.find((candidate) => candidate.id === harness.connectionId);
      if (connection) connection.generation += 1;
    });
    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "m1", { favorite: true }), { code: "not-found" }, "the connection generation moved");
  });
});

test("a revoked grant refuses the write of the account that lost it", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [BOB] });
    harness.injectBeforeUpdate((state) => {
      const library = state.remoteLibraries?.find((candidate) => candidate.id === harness.libraryId);
      if (library) library.allowedUsers = [];
    });
    await assert.rejects(harness.personal.patch(harness.bob, harness.libraryId, "m1", { favorite: true }), { code: "not-found" });
  });
});

test("the tracking preference is read from the state the write lands on", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 42, duration: 100 });
    harness.injectBeforeUpdate((state) => {
      const data = state.userData?.[ADA];
      if (data) data.prefs = { ...(data.prefs ?? {}), trackProgress: false };
    });
    const patched = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 99, mediaSourceId: "v2", favorite: true });
    assert.equal(patched.position, 42, "a position queued behind the change is dropped");
    assert.equal(patched.mediaSourceId, undefined, "and so is the version tied to the position");
    assert.equal(patched.favorite, true, "an explicit toggle still lands");
  });
});

test("switching the chosen version resets a stale position", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 30, duration: 100, mediaSourceId: "v1" });
    const switched = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { mediaSourceId: "v2" });
    assert.equal(switched.mediaSourceId, "v2");
    assert.equal(switched.position, 0, "the old position does not survive a version change");
    const resumed = await harness.personal.patch(harness.admin, harness.libraryId, "m1", { mediaSourceId: "v2", position: 12 });
    assert.equal(resumed.position, 12);
  });
});

test("the authorized list hides records for a library the account can no longer reach", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [BOB] });
    await harness.personal.patch(harness.bob, harness.libraryId, "m1", { favorite: true });
    assert.equal((await harness.personal.list(harness.bob)).length, 1);
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [] });
    assert.deepEqual(await harness.personal.list(harness.bob), []);
  });
});

const seedPlayable = (harness: Harness, id: string, over: Partial<ProviderItem> = {}) => {
  harness.server.detailOf[id] = { id, name: `Movie ${id}`, type: "movie", providerIds: {}, ...over };
  harness.server.ancestorsOf[id] = ["remote-1"];
  harness.server.versionsOf[id] = [{ id: "v1", name: "1080p" }];
};

test("cards project resume rows and hide unstarted, finished and watched ones", async () => {
  await withHarness(async (harness) => {
    seedPlayable(harness, "m2");
    seedPlayable(harness, "m3");
    seedPlayable(harness, "m4");
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    await harness.personal.patch(harness.admin, harness.libraryId, "m2", { position: 0, duration: 100 });
    await harness.personal.patch(harness.admin, harness.libraryId, "m3", { position: 95, duration: 100 });
    await harness.personal.patch(harness.admin, harness.libraryId, "m4", { position: 40, duration: 100, watched: true });
    await harness.personal.patch(harness.admin, harness.libraryId, "s1", { favorite: true });
    const resume = await harness.personal.cards(harness.admin, { filter: "resume" });
    assert.deepEqual(resume.items.map((card) => card.itemId), ["m1"]);
    assert.equal(resume.items[0]!.kind, "remote");
    assert.match(resume.items[0]!.poster!, /\/items\/m1\/artwork\/Primary\?c=2$/);
    assert.equal(JSON.stringify(resume).includes("media-server:"), false);
    const favorites = await harness.personal.cards(harness.admin, { filter: "favorites" });
    assert.deepEqual(favorites.items.map((card) => card.itemId), ["s1"]);
  });
});

test("a role the provider reports absent is remembered and keeps the card URL off", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.m1 = { ...movie("m1", "Alien"), hasPrimaryImage: false, hasBackdropImage: false };
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });

    const resume = await harness.personal.cards(harness.admin, { filter: "resume" });
    assert.deepEqual(resume.items.map((card) => card.itemId), ["m1"]);
    assert.equal("poster" in resume.items[0]!, false, "the absent poster has no URL");
    assert.equal("wide" in resume.items[0]!, false, "the absent backdrop has no URL");

    const stored = harness.store.userData(ADA).remoteMedia as Record<string, { primaryAbsent?: boolean; backdropAbsent?: boolean }>;
    const row = stored[Object.keys(stored)[0]!]!;
    assert.equal(row.primaryAbsent, true);
    assert.equal(row.backdropAbsent, true);

    // A round trip through validRecord has to keep the flags, or the next read strips them.
    await harness.store.flush();
    const fresh = await harness.reload();
    const reread = new MediaServerPersonal(fresh, harness.manager);
    const again = await reread.cards(harness.admin, { filter: "resume" });
    assert.equal("poster" in again.items[0]!, false, "the flag survives a reload");
    assert.equal("wide" in again.items[0]!, false);
  });
});

test("a row written before the absence flags still emits both current URLs", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const stored = harness.store.userData(ADA).remoteMedia as Record<string, Record<string, unknown>>;
    const key = Object.keys(stored)[0]!;
    await harness.store.update((state) => {
      const row = (state.userData![ADA]!.remoteMedia as Record<string, Record<string, unknown>>)[key]!;
      delete row.primaryAbsent;
      delete row.backdropAbsent;
      row.primaryImageTag = "planted";
    });

    const resume = await harness.personal.cards(harness.admin, { filter: "resume" });
    assert.equal(resume.items.length, 1);
    assert.match(resume.items[0]!.poster!, /\/items\/m1\/artwork\/Primary\?c=2$/);
    assert.match(resume.items[0]!.wide!, /\/items\/m1\/artwork\/Backdrop\?c=2$/);
    assert.equal(resume.items[0]!.poster!.includes("tag="), false, "a planted tag never reaches the card");
  });
});

test("a card of a row with a Thumb carries the Thumb, the card of a row without one the Backdrop", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.m1 = { ...movie("m1", "Alien"), thumbImageTag: "thumb-1" };
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    // A second row whose provider reports no Thumb keeps the Backdrop it always drew.
    harness.server.detailOf.m2 = { ...movie("m2", "Aliens"), backdropImageTag: "back-2" };
    harness.server.ancestorsOf.m2 = ["remote-1"];
    await harness.personal.patch(harness.admin, harness.libraryId, "m2", { position: 5, duration: 100 });

    const resume = await harness.personal.cards(harness.admin, { filter: "resume" });
    const byItem = new Map(resume.items.map((card) => [card.itemId, card]));
    assert.match(byItem.get("m1")!.wide!, /\/items\/m1\/artwork\/Thumb\?c=2$/);
    assert.match(byItem.get("m2")!.wide!, /\/items\/m2\/artwork\/Backdrop\?c=2$/);
  });
});

test("cards mark a library partial when it cannot be confirmed and project nothing for it", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    harness.server.policy = { ...harness.server.policy, mediaPlayback: false };
    forgetSession(harness);
    const partial = await harness.personal.cards(harness.admin, { filter: "resume" });
    assert.deepEqual(partial.items, [], "an unconfirmed library projects no stored labels");
    assert.equal(partial.partial, true);
    harness.server.policy = { ...harness.server.policy, mediaPlayback: true };
    forgetSession(harness);
    const confirmed = await harness.personal.cards(harness.admin, { filter: "resume" });
    assert.deepEqual(confirmed.items.map((card) => card.itemId), ["m1"]);
    assert.equal(confirmed.partial, undefined);
  });
});

test("cards never project a malformed persisted row and never read another account's", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const stored = harness.store.userData(ADA).remoteMedia as Record<string, { key: string }>;
    const key = Object.keys(stored)[0]!;
    await harness.store.update((state) => {
      (state.userData![ADA]!.remoteMedia as Record<string, { key: string }>)[key]!.key = `remote:${"0".repeat(64)}`;
    });
    assert.deepEqual((await harness.personal.cards(harness.admin, { filter: "resume" })).items, [], "a row whose stored key disagrees is not projected");
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [BOB] });
    assert.deepEqual((await harness.personal.cards(harness.bob, { filter: "resume" })).items, [], "another account's rows are never read");
  });
});

test("assertCardsCurrent refuses a card projection once the connection moves", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const cards = await harness.personal.cards(harness.admin, { filter: "resume" });
    harness.personal.assertCardsCurrent(harness.admin, cards);
    await harness.manager.patchConnection(harness.admin, harness.connectionId, { enabled: false });
    assert.throws(() => harness.personal.assertCardsCurrent(harness.admin, cards), { status: 404 });
    assert.throws(() => harness.personal.assertCardsCurrent(harness.admin, { items: [], total: 0 }), { status: 404 }, "an unproved object is refused");
  });
});

/** A second attached library holding one resume row, so a projection spans two groups. */
const addLibraryWithRow = async (harness: Harness, remoteId: string, itemId: string, position = 20) => {
  harness.server.libraries.push({ id: remoteId, name: `Library ${remoteId}`, type: "movie" });
  harness.server.detailOf[itemId] = movie(itemId);
  harness.server.ancestorsOf[itemId] = [remoteId];
  harness.server.versionsOf[itemId] = [{ id: "v1", name: "1080p" }];
  const library = await harness.manager.attachLibrary(harness.admin, harness.connectionId, { remoteId });
  await harness.personal.patch(harness.admin, library.id, itemId, { position, duration: 100 });
  return library;
};

test("a card projection is refused for an authority other than the one it was built for", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const cards = await harness.personal.cards(harness.admin, { filter: "resume" });
    harness.personal.assertCardsCurrent(harness.admin, cards);
    assert.throws(() => harness.personal.assertCardsCurrent(harness.bob, cards), { status: 404 }, "another account cannot re-prove somebody else's cards");
  });
});

test("assertCardsCurrent refuses a projection whose captured identity or switch moved", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const cards = await harness.personal.cards(harness.admin, { filter: "resume" });
    harness.personal.assertCardsCurrent(harness.admin, cards);
    await harness.store.update((state) => {
      const connection = state.mediaConnections?.find((candidate) => candidate.id === harness.connectionId);
      if (connection) connection.serverId = "server-2";
    });
    assert.throws(() => harness.personal.assertCardsCurrent(harness.admin, cards), { status: 404 }, "a changed remote identity is refused");
  });
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const cards = await harness.personal.cards(harness.admin, { filter: "resume" });
    await harness.store.update((state) => {
      const library = state.remoteLibraries?.find((candidate) => candidate.id === harness.libraryId);
      if (library) library.remoteId = "remote-9";
    });
    assert.throws(() => harness.personal.assertCardsCurrent(harness.admin, cards), { status: 404 }, "a changed upstream library is refused");
  });
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const cards = await harness.personal.cards(harness.admin, { filter: "resume" });
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { showInContinueWatching: false });
    assert.throws(() => harness.personal.assertCardsCurrent(harness.admin, cards), { status: 404 }, "the switch that put the library in this projection was turned off");
  });
});

test("a Home switch turned off while the library was confirmed refuses the projection", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const real = harness.manager.verifyLibrary.bind(harness.manager);
    harness.manager.verifyLibrary = (async (authority, libraryId, signal) => {
      await real(authority, libraryId, signal);
      await harness.store.update((state) => {
        const library = state.remoteLibraries?.find((candidate) => candidate.id === harness.libraryId);
        if (library) library.showInContinueWatching = false;
      });
    }) as typeof harness.manager.verifyLibrary;
    await assert.rejects(harness.personal.cards(harness.admin, { filter: "resume" }), { status: 404 },
      "cards are re-proved against the switches as they stand when the answer is built");
  });
});

test("a confirmation that ignores its abort still loses the deadline race", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    let release!: () => void;
    const hang = new Promise<void>((resolve) => { release = resolve; });
    harness.manager.verifyLibrary = (async () => { await hang; }) as typeof harness.manager.verifyLibrary;
    const started = Date.now();
    const cards = await harness.personal.cards(harness.admin, { filter: "resume", onHome: true });
    assert.equal(cards.partial, true, "the unconfirmed library makes the answer partial");
    assert.deepEqual(cards.items, [], "and projects nothing for it");
    assert.ok(Date.now() - started < 5_000, "the answer never waits for work that ignores the abort");
    release();
  });
});

test("a confirmations own signal is aborted when the budget is spent", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    let seen: AbortSignal | undefined;
    harness.manager.verifyLibrary = (async (_authority, _libraryId, signal?: AbortSignal) => {
      seen = signal;
      await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => resolve(), { once: true }); });
      throw new MediaServerError("cancelled", "The media-server request was cancelled.");
    }) as typeof harness.manager.verifyLibrary;
    const cards = await harness.personal.cards(harness.admin, { filter: "resume", onHome: true });
    assert.equal(seen?.aborted, true, "the work is told its deadline is spent");
    assert.equal(cards.partial, true);
  });
});

test("the whole budget bounds how many confirmations start and never scans past it", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    await addLibraryWithRow(harness, "remote-2", "m2");
    await addLibraryWithRow(harness, "remote-3", "m3");
    let started = 0;
    harness.manager.verifyLibrary = (async () => {
      started += 1;
      await new Promise<void>(() => undefined);
    }) as typeof harness.manager.verifyLibrary;
    const cards = await harness.personal.cards(harness.admin, { filter: "resume", onHome: true });
    assert.equal(started, 2, "no more than two confirmations run at once");
    assert.equal(cards.partial, true);
    assert.deepEqual(cards.items, []);
  });
});

test("one shared deadline prevents extra confirmations when the wall clock lags", async (context) => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    await addLibraryWithRow(harness, "remote-2", "m2");
    await addLibraryWithRow(harness, "remote-3", "m3");
    let started = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    harness.manager.verifyLibrary = (async () => { started += 1; await held; }) as typeof harness.manager.verifyLibrary;
    const epoch = Date.now();
    let reads = 0;
    const clock = context.mock.method(Date, "now", () => epoch + (reads++ === 0 ? 0 : 250));
    try {
      const cards = await harness.personal.cards(harness.admin, { filter: "resume", onHome: true });
      assert.equal(started, 2, "an expired confirmation cannot restart work before the shared budget aborts");
      assert.equal(cards.partial, true);
      assert.deepEqual(cards.items, []);
    } finally {
      clock.mock.restore();
      release();
    }
  });
});

test("a spent budget keeps the sibling that was confirmed", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    const second = await addLibraryWithRow(harness, "remote-2", "m2");
    const real = harness.manager.verifyLibrary.bind(harness.manager);
    harness.manager.verifyLibrary = (async (authority, libraryId, signal) => {
      if (libraryId === second.id) return real(authority, libraryId, signal);
      await new Promise<void>(() => undefined);
    }) as typeof harness.manager.verifyLibrary;
    const cards = await harness.personal.cards(harness.admin, { filter: "resume", onHome: true });
    assert.deepEqual(cards.items.map((card) => card.itemId), ["m2"], "the library that answered is still projected");
    assert.equal(cards.partial, true, "and the one that ran out of time is marked partial");
    harness.personal.assertCardsCurrent(harness.admin, cards);
  });
});

test("cancelling the caller stops the queue and aborts the confirmations in flight", async () => {
  await withHarness(async (harness) => {
    await harness.personal.patch(harness.admin, harness.libraryId, "m1", { position: 12, duration: 100 });
    await addLibraryWithRow(harness, "remote-2", "m2");
    let inFlight = 0;
    let aborted = 0;
    harness.manager.verifyLibrary = (async (_authority, _libraryId, signal?: AbortSignal) => {
      inFlight += 1;
      await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => { aborted += 1; resolve(); }, { once: true }); });
    }) as typeof harness.manager.verifyLibrary;
    const caller = new AbortController();
    const running = harness.personal.cards(harness.admin, { filter: "resume" }, caller.signal);
    while (inFlight < 2) await new Promise((resolve) => setImmediate(resolve));
    caller.abort();
    await assert.rejects(running, { status: 401 }, "a cancelled caller is answered as signed out");
    assert.equal(aborted, 2, "both confirmations in flight were signalled");
  });
});

test("the favourites opt-out hides the destination without deleting the stored row and never touches resume", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { allowedUsers: [BOB] });
    await harness.personal.patch(harness.bob, harness.libraryId, "m1", { position: 30, duration: 100, favorite: true });
    assert.equal((await harness.personal.cards(harness.bob, { filter: "favorites" })).items.length, 1);

    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { showInFavorites: false });
    assert.equal((await harness.personal.cards(harness.bob, { filter: "favorites" })).items.length, 0, "the favourites destination is off");
    const stored = harness.store.userData(BOB).remoteMedia as Record<string, unknown>;
    assert.equal(Object.keys(stored).length, 1, "the stored favourite row is kept, not deleted");
    assert.equal((await harness.personal.cards(harness.bob, { filter: "resume" })).items.length, 1, "resume is never governed by the favourites switch");

    await harness.manager.patchLibrary(harness.admin, harness.libraryId, { showInFavorites: true });
    assert.equal((await harness.personal.cards(harness.bob, { filter: "favorites" })).items.length, 1, "re-enabling brings the row back");
  });
});


test("folder personal-state writes are refused instead of returning a row that cannot be read", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.f1 = { id: "f1", name: "Folder", type: "folder", providerIds: {} };
    harness.server.ancestorsOf.f1 = ["remote-1"];
    await assert.rejects(harness.personal.patch(harness.admin, harness.libraryId, "f1", { favorite: true }), { code: "invalid-input" });
  });
});

/** The same account with a watch history, as the running server has it. */
const withHistory = (h: Harness, over: { on?: () => boolean; ids?: (type: "movie" | "series", id: string) => string[] } = {}) => {
  const queued: string[] = [];
  const personal = new MediaServerPersonal(h.store, h.manager, undefined, over.ids, {
    enabled: over.on ?? (() => true), trackers: () => ["trakt"], queued: (userId) => { queued.push(userId); },
  });
  return {
    personal, queued,
    mark: (itemId: string, patch: Record<string, unknown>) => personal.patch(h.admin, h.libraryId, itemId, patch),
    read: async (itemId: string) => (await personal.read(h.admin, h.libraryId, itemId)).watched,
    data: () => h.store.userData(ADA),
    give: (fields: Record<string, unknown>) => h.store.update((state) => {
      state.userData = { ...(state.userData ?? {}), [ADA]: { ...h.store.userData(ADA), ...fields } };
    }),
    outbox: () => Object.values(h.store.userData(ADA).trackerOutbox ?? {}) as Array<{ kind: string; action?: string; episode: number }>,
  };
};
const MARKED_AT = "2026-01-01T00:00:00.000Z";
const row = (kind: "movie" | "episode", id: string, season: number, episode: number, played: 0 | 1) =>
  ({ [watchedItemKey(kind, id, season, episode)]: { played, plays: played, origin: "manual", updatedAt: MARKED_AT } });

test("a film marked at a media server is marked in the history the catalogue reads, both ways", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness);
    // Taken off in the catalogue: a mark made here afterwards has to win over that.
    await history.give({ watched: row("movie", "tt0078748", 0, 0, 0) });
    assert.equal((await history.mark("tm", { watched: true })).watched, true);
    assert.equal(isFilmWatched(history.data(), ["tt0078748"]), true);
    assert.ok((history.data().watchedTitles as Record<string, unknown>)["movie:tt0078748"], "and it feeds the recommendations");
    assert.deepEqual(history.outbox().map(({ kind, action }) => [kind, action]), [["movie", undefined]]);

    assert.equal((await history.mark("tm", { watched: false })).watched, false);
    assert.equal(isFilmWatched(history.data(), ["tt0078748"]), false);
    assert.deepEqual(history.data().watchedTitles, {});
    assert.deepEqual(history.outbox().map(({ kind, action }) => [kind, action]), [["movie", "remove"]]);
    assert.deepEqual(history.queued, [ADA, ADA]);
  });
});

test("an item reads as watched when the catalogue says so, and a mark repeated there lands", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness, { ids: (_type, id) => id === "tt0078748" ? [id, "tmdb:348"] : [id] });
    await history.give({
      watched: { ...row("movie", "tmdb:348", 0, 0, 1), ...row("episode", "tt0903747", 1, 2, 0) },
      watchedFloors: { tt0903747: { season: 1, episode: 2, at: MARKED_AT } },
    });
    assert.equal(await history.read("tm"), true, "under any id the film is known by");
    assert.equal(await history.read("te1"), true, "covered by the episodes watched before the history began");
    assert.equal(await history.read("te2"), false, "a mark taken off beats that");
    assert.equal(await history.read("m1"), false, "a film nobody can name has only its own mark");

    await history.mark("te1", { watched: true });
    await history.give({ watched: row("episode", "tt0903747", 1, 1, 0) });
    assert.equal(await history.read("te1"), false, "the catalogue's later word");
    assert.equal((await history.mark("te1", { watched: true })).watched, true, "is not mistaken for nothing to do");
    assert.equal(isEpisodeWatched(history.data(), ["tt0903747"], 1, 1), true);
  });
});

test("an episode marked at a media server counts for its show the way it does in the catalogue", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness);
    const pointer = { name: "Show", season: 1, episode: 2, updatedAt: MARKED_AT };
    await history.give({
      titleStatus: { "series:tt0903747": { status: "planned", updatedAt: MARKED_AT, ids: ["tt0903747"] } },
      watchedSeries: { tt0903747: pointer },
    });
    await history.mark("te2", { watched: true });
    assert.deepEqual(history.data().titleStatus, {}, "the older status gives way");
    assert.deepEqual(history.data().watchedSeries, { tt0903747: pointer }, "one episode does not move where the show stands");
    await history.mark("te2", { watched: false });
    assert.deepEqual(history.data().watchedSeries, { tt0903747: { ...pointer, episode: 1 } }, "until it is taken off");
    await history.mark("te1", { watched: true });
    await history.mark("te1", { watched: false });
    assert.deepEqual(history.data().watchedSeries, {});
  });
});

test("a star or a position is no mark, and without a history a mark stays with its item", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness);
    await history.mark("tm", { favorite: true });
    await history.mark("te1", { position: 99, duration: 100, final: true });
    assert.deepEqual(history.data().watched ?? {}, {});
    const off = withHistory(harness, { on: () => false });
    await off.give({ watched: row("movie", "tt0078748", 0, 0, 1) });
    assert.equal(await off.read("tm"), false);
    await off.mark("tm", { watched: true });
    assert.deepEqual(off.data().watched, row("movie", "tt0078748", 0, 0, 1));
    assert.deepEqual(off.outbox(), []);
    assert.deepEqual([...history.queued, ...off.queued], []);
  });
});

test("an account that keeps no positions sends its marks to no tracker", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness);
    await history.give({ prefs: { trackProgress: false } });
    await history.mark("tm", { watched: true });
    assert.equal(isFilmWatched(history.data(), ["tt0078748"]), true);
    assert.deepEqual(history.outbox(), []);
  });
});

test("a mark made in the catalogue reaches the records of that title and waits for their server", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness);
    for (const itemId of ["tm", "tm2", "te1", "te2", "ts"]) await history.mark(itemId, { favorite: true });
    await harness.store.update((state) => { state.mediaConnections!.find((one) => one.id === harness.connectionId)!.marksFrom = ADA; });
    let waiting = 0;
    history.personal.onUnsent = () => { waiting += 1; };
    const note = (...args: [type: "movie" | "series", ids: string[], episodes: Array<{ season: number; episode: number }>, watched: boolean]) =>
      harness.store.update((state) => { history.personal.noteWatched(state.userData![ADA]!, ...args, ADA); });
    const flags = () => Object.fromEntries(["tm", "tm2", "te1", "te2", "ts"].map((itemId) => {
      const record = recordOf(harness, itemId)!;
      return [itemId, [record.watched, Object.keys((record.unsent ?? {}) as object)]];
    }));
    const quiet = [false, []];
    await note("movie", ["tt0078748"], [], true);
    assert.deepEqual(flags(), { tm: [true, ["watched"]], tm2: quiet, te1: quiet, te2: quiet, ts: quiet });
    await note("series", ["tt0903747"], [{ season: 1, episode: 2 }], true);
    assert.deepEqual(flags(), { tm: [true, ["watched"]], tm2: quiet, te1: quiet, te2: [true, ["watched"]], ts: quiet });
    const before = history.data().remoteMedia;
    await note("series", ["tt0903747"], [{ season: 1, episode: 2 }], true);
    assert.equal(history.data().remoteMedia, before, "a mark they already have writes nothing");
    assert.equal(waiting, 2);
    await note("series", ["tt0903747"], [{ season: 1, episode: 2 }], false);
    assert.equal(recordOf(harness, "te2")!.watched, false);
  });
});

test("a mark made before the title was known counts once it is, and is kept under the title", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness);
    const known = { tm: harness.server.detailOf.tm!, ts: harness.server.detailOf.ts! };
    harness.server.detailOf.tm = { ...known.tm, providerIds: {} };
    harness.server.detailOf.ts = { ...known.ts, providerIds: {} };
    for (const itemId of ["tm", "te1", "te2"]) assert.equal((await history.mark(itemId, { watched: true })).watched, true);
    assert.equal(recordOf(harness, "tm")!.title, undefined);
    assert.equal(isFilmWatched(history.data(), ["tt0078748"]), false);

    Object.assign(harness.server.detailOf, known);
    // A later process: nothing of the first reading is remembered.
    const later = withHistory(harness);
    await later.give({ watched: row("episode", "tt0903747", 1, 2, 0) });
    (harness.manager as unknown as { metadata: Map<string, unknown> }).metadata.clear();
    assert.equal(await later.read("tm"), true);
    assert.equal(await later.read("te1"), true);
    assert.equal(await later.read("te2"), false, "a mark taken off in the catalogue beats it");
    await harness.store.update(() => undefined);
    assert.deepEqual(recordOf(harness, "tm")!.title, { type: "movie", id: "tt0078748" });
    assert.equal(isFilmWatched(later.data(), ["tt0078748"]), true, "so the catalogue sees it");
    assert.equal(isEpisodeWatched(later.data(), ["tt0903747"], 1, 1), true);
    assert.equal(isEpisodeWatched(later.data(), ["tt0903747"], 1, 2), false);
  });
});

test("a mark made or taken off at one server reaches the copy on another", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness);
    await history.mark("tm", { favorite: true });
    await history.personal.patch(harness.admin, harness.embyLibraryId, "tm", { favorite: true });
    await harness.store.update((state) => { for (const one of state.mediaConnections!) one.marksFrom = ADA; });
    const copies = () => (Object.values(history.data().remoteMedia!) as Array<{ watched: boolean; unsent?: object }>)
      .map(({ watched, unsent }) => [watched, Object.keys(unsent ?? {})]);
    await history.mark("tm", { watched: true });
    assert.deepEqual(copies(), [[true, ["watched"]], [true, ["watched"]]]);
    await history.mark("tm", { watched: false });
    assert.deepEqual(copies().map(([watched]) => watched), [false, false]);
  });
});

test("taking off the first episode of a season leaves the show at the last one seen before it", async () => {
  await withHarness(async (harness) => {
    const history = withHistory(harness);
    harness.server.detailOf.te2 = { ...harness.server.detailOf.te2!, season: 2, episode: 1 };
    const pointer = { name: "Show", season: 2, episode: 1, updatedAt: MARKED_AT };
    const seen = { ...row("episode", "tt0903747", 1, 2, 1), ...row("episode", "tt0903747", 1, 3, 1), ...row("episode", "tt0903747", 1, 4, 0),
      ...row("episode", "tt0903747", 0, 9, 1), ...row("episode", "tt0903747", 2, 1, 1), ...row("episode", "tt5", 1, 9, 1) };
    await history.give({ watchedSeries: { tt0903747: pointer }, watched: seen });
    await history.mark("te2", { watched: false });
    assert.deepEqual(history.data().watchedSeries, { tt0903747: { ...pointer, season: 1, episode: 3 } });

    await history.give({ watchedSeries: { tt0903747: pointer }, watched: {}, watchedFloors: { tt0903747: { season: 1, episode: 6, at: MARKED_AT } } });
    await history.mark("te2", { watched: true });
    await history.mark("te2", { watched: false });
    assert.deepEqual(history.data().watchedSeries, { tt0903747: { ...pointer, season: 1, episode: 6 } }, "or where the history began");
  });
});
