import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ForbiddenError } from "./roles.js";
import { ResourceError } from "./media-resources.js";
import { MediaServerIndex } from "./media-server-index.js";
import { flushLog, initLogger, readLog } from "./logger.js";
import { remoteIdsMatch } from "./media-server-match.js";
import { MediaServerManager, type MediaServerAuthority } from "./media-server-manager.js";
import { canonicalRemoteDownloadReference, type RemoteDownloadReference } from "./media-server-download.js";
import {
  createMediaServerProvider,
  type MediaServerProvider,
  type ProviderItem,
  type ProviderLibrary,
  type ProviderPlaybackInfo,
  type ProviderPlaybackReport,
  type ProviderTarget,
  type ProviderVersion,
  type RemoteAccountPolicy,
} from "./media-server-provider.js";
import { openRemoteContent, remoteSecretStamp, sealRemoteContent, type RemoteContentRef } from "./media-server-reference.js";
import { MediaServerSecrets } from "./media-server-secrets.js";
import { TrackerSecrets } from "./tracker-secrets.js";
import type { MediaServerTransport, MediaServerTransportConfig } from "./media-server-security.js";
import {
  MEDIA_SERVER_CAPABILITIES,
  MediaServerError,
  remoteProgressKey,
  type MediaServerKind,
  type MediaServerKindCapabilities,
} from "./media-server-types.js";
import type { LibraryRecord } from "./libraries.js";
import { RemoteImageCache } from "./remote-image-cache.js";
import { Store } from "./store.js";
import { emptyUserData, type UserRecord } from "./users.js";

const ADA = "usr_00000001";
const BOB = "usr_00000002";
const CAROL = "usr_00000003";

const account = (over: Partial<UserRecord> & Pick<UserRecord, "id" | "username">): UserRecord => ({
  passwordHash: "scrypt$aa$bb",
  secret: `secret-${over.id}`,
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const admin = account({ id: ADA, username: "ada", role: "admin" });
const bob = account({ id: BOB, username: "bob" });
const carol = account({ id: CAROL, username: "carol" });

const movie = (id: string, name = `Movie ${id}`): ProviderItem => ({ id, name, type: "movie", providerIds: {} });
const episode = (id: string, over: Partial<ProviderItem>): ProviderItem => ({ id, name: `Episode ${id}`, type: "episode", providerIds: {}, ...over });
const folder = (id: string, over: Partial<ProviderItem> = {}): ProviderItem => ({ id, name: `Folder ${id}`, type: "folder", providerIds: {}, ...over });
const artMovie = (id: string): ProviderItem => ({ id, name: `Movie ${id}`, type: "movie", providerIds: {}, hasPrimaryImage: true });

/** One local library, seeded straight into the store the manager validates a patch against. */
const localLibrary = (id: string, type: "movie" | "series" | "mixed", over: Partial<LibraryRecord> = {}): LibraryRecord => ({
  id, name: id, type, root: `/downloads/${id}`, enabled: true, order: 0,
  addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false, ...over,
});

interface Nudge { op: string; wait: Promise<void>; entered?: () => void }

interface FakePage { items: ProviderItem[]; total: number; cursor?: string }

class FakeServer {
  serverId = "server-1";
  accountId = "user-1";
  token = "token-value-1";
  policy: RemoteAccountPolicy = { disabled: false, mediaPlayback: true, allFolders: true, folderIds: [], hasAdditionalRestrictions: false };
  libraries: ProviderLibrary[] = [];
  items: Record<string, ProviderItem[]> = {};
  directories: Record<string, ProviderItem[]> = {};
  directoryCalls: Array<{ parentId: string; target: ProviderTarget; options: Record<string, unknown> }> = [];
  directoryOverride: ((parentId: string, options: { cursor?: string; limit?: number; type?: string }) => FakePage) | undefined;
  detailOf: Record<string, ProviderItem> = {};
  ancestorsOf: Record<string, string[]> = {};
  versionsOf: Record<string, ProviderVersion[]> = {};
  playbackInfoOf: Record<string, ProviderPlaybackInfo> = {};
  playbackInfoCalls: Array<{ token: string; accountId: string; itemId: string; options: Record<string, unknown> }> = [];
  original: { status?: number; headers?: Record<string, string>; error?: MediaServerError } | undefined;
  originalCalls = 0;
  originalRequests: Array<Record<string, unknown>> = [];
  originalCancelled = 0;
  asset: { bytes: Uint8Array; contentType: string } | undefined;
  assetRequests: Array<Record<string, unknown>> = [];
  artwork: { bytes: Uint8Array; contentType: string; status?: number; error?: MediaServerError } | undefined;
  artworkRequests: Array<Record<string, unknown>> = [];
  artworkCancelled = 0;
  /** The provider-id search surface: the flat catalogue a bounded match reads, and the calls. */
  catalogue: ProviderItem[] = [];
  matchCalls: Array<{ ids: unknown; type: string; nameHint?: string }> = [];
  findOverride: ((ids: unknown, type: string, nameHint?: string) => ProviderItem[]) | undefined;
  /** The people each catalogue item lists, and the person lookups asked, by library and name. */
  peopleOf: Record<string, string[]> = {};
  personCalls: Array<{ library: string; name: string }> = [];
  /** The TMDB ids a Plex section index holds, and the lookups made in it. */
  heldIds: string[] = [];
  heldCalls: Array<{ library: string; type: string; tmdb: string[] }> = [];
  calls: string[] = [];
  /** The wall-clock time of each provider operation start, for the pacing assertions. */
  startTimes: number[] = [];
  errors: Record<string, MediaServerError> = {};
  playbackReports: Array<{ token: string; itemId: string; report: ProviderPlaybackReport }> = [];
  logoutCalls: string[] = [];
  logoutObserver: (() => void) | undefined;
  logoutErrorFor: ((token: string) => unknown) | undefined;
  logoutWait: Promise<void> | undefined;
  nudge: Nudge | undefined;
  pageOverride: ((options: { cursor?: string; offset?: number; limit?: number; includeItemTypes?: string }) => FakePage | Promise<FakePage>) | undefined;
  closed = 0;
  /** Provider operations live at once, and the high-water mark across a test. */
  activeOps = 0;
  maxActiveOps = 0;

  async run(operation: string): Promise<void> {
    this.calls.push(operation);
    this.startTimes.push(Date.now());
    this.activeOps += 1;
    if (this.activeOps > this.maxActiveOps) this.maxActiveOps = this.activeOps;
    try {
      const error = this.errors[operation];
      if (error) throw error;
      if (this.nudge?.op === operation) { this.nudge.entered?.(); await this.nudge.wait; }
    } finally {
      this.activeOps -= 1;
    }
  }
}

const clone = <T>(value: T): T => structuredClone(value);

const tick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

const stubProvider = (server: FakeServer): MediaServerProvider => ({
  verifyIdentity: async () => { await server.run("info"); return { serverId: server.serverId, version: "1.0.0" }; },
  authenticate: async (username, password) => {
    await server.run("login");
    if (typeof username !== "string" || !username || typeof password !== "string" || !password) throw new MediaServerError("invalid-input", "bad credentials");
    return { serverId: server.serverId, accountId: server.accountId, token: server.token };
  },
  logout: async (token) => {
    server.logoutCalls.push(token);
    server.logoutObserver?.();
    await server.run("logout");
    const error = server.logoutErrorFor?.(token);
    if (error) throw error;
    if (server.logoutWait) await server.logoutWait;
  },
  currentAccount: async () => { await server.run("user"); return { accountId: server.accountId, policy: clone(server.policy) }; },
  listLibraries: async () => { await server.run("views"); return clone(server.libraries); },
  pageItems: async (_token, _account, target, _library, options) => {
    await server.run("items");
    if (server.pageOverride) return server.pageOverride(options ?? {});
    const all = server.items[target.id] ?? [];
    const offset = options?.offset ?? (options?.cursor ? Number(Buffer.from(options.cursor, "base64url").toString("utf8")) : 0);
    const limit = options?.limit ?? 100;
    const slice = all.slice(offset, offset + limit);
    const next = offset + slice.length < all.length ? Buffer.from(String(offset + slice.length), "utf8").toString("base64url") : undefined;
    return { items: clone(slice), total: all.length, ...(next === undefined ? {} : { cursor: next }) };
  },
  pageDirectory: async (_token, _account, target, _library, options) => {
    await server.run("directory");
    server.directoryCalls.push({ parentId: target.id, target, options: options as unknown as Record<string, unknown> });
    if (server.directoryOverride) return server.directoryOverride(target.id, options);
    const base = server.directories[target.id] ?? server.items[target.id] ?? [];
    const needle = options?.search?.toLowerCase();
    const wanted = options?.type;
    const all = base.filter((item) =>
      (wanted === undefined || item.type === wanted)
      && (needle === undefined || needle.length === 0 || item.name.toLowerCase().includes(needle)));
    const offset = options?.cursor ? Number(Buffer.from(options.cursor, "base64url").toString("utf8")) : 0;
    const limit = options?.limit ?? 60;
    const slice = all.slice(offset, offset + limit);
    const next = offset + slice.length < all.length ? Buffer.from(String(offset + slice.length), "utf8").toString("base64url") : undefined;
    return { items: clone(slice), total: all.length, ...(next === undefined ? {} : { cursor: next }) };
  },
  findByProviderIds: async (_token, _account, target, _library, ids, type, nameHint) => {
    await server.run("find");
    server.matchCalls.push({ ids: clone(ids), type, ...(nameHint === undefined ? {} : { nameHint }) });
    if (server.findOverride) return clone(server.findOverride(ids, type, nameHint));
    return clone(server.catalogue.filter((item) => item.type === type && remoteIdsMatch(ids, item.providerIds)));
  },
  heldTitles: async (_token, _account, target, type, titles) => {
    await server.run("held");
    server.heldCalls.push({ library: target.remoteId, type, tmdb: titles.map((title) => title.tmdb) });
    return titles.map((title) => title.tmdb).filter((id) => server.heldIds.includes(id));
  },
  titlesWithPerson: async (_token, _account, target, name) => {
    await server.run("person");
    server.personCalls.push({ library: target.id, name });
    return clone(server.catalogue.filter((item) => server.peopleOf[item.id]?.includes(name)));
  },
  detail: async (_token, _account, itemId) => {
    await server.run("detail");
    const item = server.detailOf[itemId];
    if (!item) throw new MediaServerError("not-found", "no such item");
    return clone(item);
  },
  inLibrary: async (_token, _account, itemId, library) => {
    await server.run("ancestors");
    return (server.ancestorsOf[itemId] ?? []).includes(library.remoteId);
  },
  versions: async (_token, _account, itemId) => { await server.run("versions"); return clone(server.versionsOf[itemId] ?? []); },
  playbackInfo: async (token, accountId, itemId, options) => {
    await server.run("playbackInfo");
    server.playbackInfoCalls.push({ token, accountId, itemId, options: clone(options) });
    return clone(server.playbackInfoOf[itemId] ?? {
      mediaSources: (server.versionsOf[itemId] ?? []).map((version) => ({
        id: version.id,
        ...(version.bitrate === undefined ? {} : { bitrate: version.bitrate }),
        supportsDirectPlay: true,
        supportsDirectStream: false,
        supportsTranscoding: false,
      })),
    });
  },
  reportPlayback: async (token, itemId, report) => {
    await server.run(`report-${report.kind}`);
    server.playbackReports.push({ token, itemId, report: clone(report) });
  },
});

const providerWithoutPlayback = (server: FakeServer): MediaServerProvider => {
  const complete = stubProvider(server);
  const { playbackInfo: _playbackInfo, reportPlayback: _reportPlayback, ...provider } = complete;
  return provider;
};

const stubTransport = (server: FakeServer): MediaServerTransport => ({
  requestJson: async () => { throw new Error("the stub provider does not use the transport"); },
  requestAsset: async (request) => {
    server.assetRequests.push(request as unknown as Record<string, unknown>);
    await server.run("asset");
    if (!server.asset) throw new Error("no asset response is configured");
    return { bytes: server.asset.bytes, contentType: server.asset.contentType };
  },
  requestArtwork: async (args) => {
    server.artworkRequests.push(args as unknown as Record<string, unknown>);
    await server.run("artwork");
    const spec = server.artwork;
    if (!spec) throw new Error("no artwork response is configured");
    if (spec.error) throw spec.error;
    return new Response(new ReadableStream<Uint8Array>({
      start: (controller) => { controller.enqueue(spec.bytes); controller.close(); },
      cancel: () => { server.artworkCancelled += 1; },
    }), { status: spec.status ?? 200, headers: { "content-type": spec.contentType } });
  },
  requestOriginal: async (request) => {
    server.originalCalls += 1;
    server.originalRequests.push(clone(request as unknown as Record<string, unknown>));
    await server.run("original");
    const spec = server.original;
    if (!spec) throw new Error("no original response is configured");
    if (spec.error) throw spec.error;
    return new Response(new ReadableStream<Uint8Array>({ cancel: () => { server.originalCancelled += 1; } }), {
      status: spec.status ?? 200,
      ...(spec.headers ? { headers: spec.headers } : {}),
    });
  },
  noteRateLimit: () => undefined,
  close: async () => { server.closed += 1; },
});

const rateLimitedTransport = () => {
  let blockedUntil = 0;
  let playbackInfoCalls = 0;
  let originalCalls = 0;
  const transport: MediaServerTransport = {
    requestJson: async (operation) => {
      const remaining = blockedUntil - Date.now();
      if (remaining > 0) {
        throw new MediaServerError("rate-limited", "The media server is rate limiting requests.", 429, remaining);
      }
      switch (operation) {
        case "info":
          return { Id: "server-1", Version: "1.0.0" };
        case "login":
          return { User: { Id: "user-1", ServerId: "server-1" }, AccessToken: "token-value-1" };
        case "user":
          return {
            Id: "user-1",
            Policy: {
              IsDisabled: false, EnableMediaPlayback: true, EnableAllFolders: true, EnabledFolders: [],
            },
          };
        case "views":
          return { Items: [{ Type: "CollectionFolder", CollectionType: "movies", Id: "lib-1", Name: "Library" }] };
        case "detail":
          return { Id: "m1", Name: "Movie", Type: "Movie" };
        case "ancestors":
          return [{ Id: "lib-1" }];
        case "versions":
          return { MediaSources: [{ Id: "v1", Protocol: "File", Name: "1080p", Container: "mkv" }] };
        case "playbackInfo":
          playbackInfoCalls += 1;
          return { ErrorCode: "RateLimitExceeded" };
        default:
          throw new Error(`unexpected provider operation ${operation}`);
      }
    },
    requestOriginal: async () => {
      originalCalls += 1;
      return new Response("x", { status: 200, headers: { "content-length": "1", "content-type": "video/mp4" } });
    },
    requestArtwork: async () => { throw new Error("unused artwork transport"); },
    requestAsset: async () => { throw new Error("unused asset transport"); },
    noteRateLimit: () => { blockedUntil = Date.now() + 30_000; },
    close: async () => undefined,
  };
  return {
    transport,
    playbackInfoCalls: () => playbackInfoCalls,
    originalCalls: () => originalCalls,
  };
};

interface Harness {
  dir: string;
  store: Store;
  vault: MediaServerSecrets;
  server: FakeServer;
  manager: MediaServerManager;
  index: MediaServerIndex;
  admin: MediaServerAuthority;
  bob: MediaServerAuthority;
  carol: MediaServerAuthority;
  /** Observes the state exactly as one write landed it. */
  onWrite(fn: (state: { mediaSecretCleanup?: string[] }) => void): void;
  /** How many writes the store has taken, so a pass that changes nothing can be told apart
   *  from one that rewrote the state. */
  writes(): number;
  revoke(): void;
  demoteOnNextWrite(): void;
  revokeBeforeNextWrite(): void;
  close(): Promise<void>;
}

const mount = async (options: {
  users?: UserRecord[];
  key?: boolean;
  remoteMedia?: Record<string, Record<string, unknown>>;
  connections?: unknown[];
  libraries?: unknown[];
  cleanupIntervalMs?: number;
  networkStartIntervalMs?: number;
  coalesceReads?: boolean;
  clock?: () => number;
  deadSessionProbeMs?: number;
  cacheRemoteImages?: boolean;
  logoutTimeoutMs?: number;
  omitPlaybackMethods?: boolean;
  providerFactory?: (kind: MediaServerKind, transport: MediaServerTransport) => MediaServerProvider;
  transportFactory?: (kind: MediaServerKind, config: MediaServerTransportConfig) => MediaServerTransport;
  capabilities?: (kind: MediaServerKind) => MediaServerKindCapabilities;
} = {}): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "media-manager-"));
  const users = options.users ?? [admin, bob, carol];
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: [],
    settings: {},
    defaultsInstalled: true,
    users,
    userData: Object.fromEntries(users.map((user) => [user.id, {
      ...emptyUserData(),
      ...(options.remoteMedia?.[user.id] === undefined ? {} : { remoteMedia: options.remoteMedia[user.id] }),
    }])),
    libraries: [],
    ...(options.connections === undefined ? {} : { mediaConnections: options.connections }),
    ...(options.libraries === undefined ? {} : { remoteLibraries: options.libraries }),
  }));
  const keyFile = path.join(dir, "secret.key");
  if (options.key !== false) await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  const store = new Store(dir, dir);
  await store.load();
  const vault = new MediaServerSecrets(path.join(dir, "vault"), options.key === false ? undefined : keyFile);
  const server = new FakeServer();
  const index = new MediaServerIndex();
  const remoteImages = options.cacheRemoteImages ? new RemoteImageCache(path.join(dir, "remote-images")) : undefined;
  if (remoteImages) await remoteImages.load();
  const manager = new MediaServerManager(store, vault, {
    providerFactory: options.providerFactory ?? (options.omitPlaybackMethods ? () => providerWithoutPlayback(server) : () => stubProvider(server)),
    transportFactory: options.transportFactory ?? ((_kind) => stubTransport(server)),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    index,
    ...(remoteImages === undefined ? {} : { remoteImages }),
    // The identical-live-session tests own the network lane, so none of the shared harness pays
    // the production 125ms start interval; a test proves the pacing with its own short interval.
    networkStartIntervalMs: options.networkStartIntervalMs ?? 0,
    ...(options.coalesceReads === undefined ? {} : { coalesceReads: options.coalesceReads }),
    ...(options.cleanupIntervalMs === undefined ? {} : { cleanupIntervalMs: options.cleanupIntervalMs }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.deadSessionProbeMs === undefined ? {} : { deadSessionProbeMs: options.deadSessionProbeMs }),
    ...(options.logoutTimeoutMs === undefined ? {} : { logoutTimeoutMs: options.logoutTimeoutMs }),
  });
  await manager.initialize();

  let revoked = false;
  const authority = (user: UserRecord): MediaServerAuthority => ({
    actor: { id: user.id, secret: user.secret },
    assertCurrent: () => { if (revoked) throw new ResourceError(401, "AUTH_REQUIRED"); },
  });

  // A demotion that lands just before the manager's own write, as a queued request would.
  const write = store.update.bind(store);
  let demote = false;
  let revokeOnWrite = false;
  let onWrite: ((state: { mediaSecretCleanup?: string[] }) => void) | undefined;
  let writes = 0;
  (store as unknown as { update(mutate: (state: { users?: UserRecord[] }) => void): Promise<void> }).update = (mutate) => {
    writes += 1;
    if (revokeOnWrite) { revokeOnWrite = false; revoked = true; }
    const observe = (state: { users?: UserRecord[]; mediaSecretCleanup?: string[] }) => { mutate(state); onWrite?.(state); };
    if (!demote) return write(observe);
    demote = false;
    void write((state) => { state.users = (state.users ?? []).map((user) => user.id === ADA ? { ...user, role: "user" } : user); });
    return write(observe);
  };

  return {
    dir, store, vault, server, manager, index,
    admin: authority(admin), bob: authority(bob), carol: authority(carol),
    onWrite: (fn) => { onWrite = fn; },
    writes: () => writes,
    revoke: () => { revoked = true; },
    demoteOnNextWrite: () => { demote = true; },
    revokeBeforeNextWrite: () => { revokeOnWrite = true; },
    close: async () => { await manager.close(); await rm(dir, { recursive: true, force: true }); },
  };
};

const withHarness = async (
  run: (harness: Harness) => Promise<void>,
  options: Parameters<typeof mount>[0] = {},
) => {
  const harness = await mount(options);
  try { await run(harness); }
  finally { await harness.close(); }
};

const connect = (harness: Harness, over: Record<string, unknown> = {}) =>
  harness.manager.createConnection(harness.admin, {
    provider: "jellyfin", name: "Media", baseUrl: "http://media.example", allowLan: false, allowLoopback: false,
    username: "reader", password: "reader-password", ...over,
  });

const seedLibrary = (harness: Harness, id: string, items: ProviderItem[]) => {
  harness.server.libraries.push({ id, name: `Library ${id}`, type: "movie" });
  harness.server.items[id] = items;
  for (const item of items) harness.server.ancestorsOf[item.id] = [id];
};

/** How many operations wait in the manager's network queue (the bound this suite owns). */
const netQueueLength = (harness: Harness): number =>
  (harness.manager as unknown as { netWaiters: unknown[] }).netWaiters.length;

/** How many network slots are reserved right now, admitted operations plus handed-over ones. */
const netActive = (harness: Harness): number =>
  (harness.manager as unknown as { activeNetwork: number }).activeNetwork;

/** The live-session reads currently shared on one connection's runtime. */
const inflightReads = (harness: Harness, connectionId: string): Map<string, { controller: AbortController; subscribers: number }> =>
  (harness.manager as unknown as { runtimes: Map<string, { inflight: Map<string, { controller: AbortController; subscribers: number }> }> })
    .runtimes.get(connectionId)?.inflight ?? new Map();

/** How many operations wait for one connection's start pacing. */
const pacerQueueLength = (harness: Harness, connectionId: string): number =>
  (harness.manager as unknown as { runtimes: Map<string, { pacer: { waiters: unknown[] } }> })
    .runtimes.get(connectionId)?.pacer.waiters.length ?? 0;

/** Runs `work` on a clock that moves only while the connection's pacing holds a start back, so a
 *  busy machine cannot delay one start and make the next gap look shorter. */
const onPacingClock = async <T>(
  t: TestContext, harness: Harness, connectionId: string, work: (advance: (ms: number) => void) => Promise<T>,
): Promise<T> => {
  const runtimes = (harness.manager as unknown as {
    runtimes: Map<string, Record<"pacer" | "dispatchPacer", { timer: unknown }>>;
  }).runtimes;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  try {
    let settled = false;
    const settle = () => { settled = true; };
    const running = work((ms) => t.mock.timers.tick(ms));
    running.then(settle, settle);
    while (!settled) {
      const runtime = runtimes.get(connectionId);
      if (runtime && (runtime.pacer.timer !== undefined || runtime.dispatchPacer.timer !== undefined)) t.mock.timers.tick(1);
      await tick();
    }
    return await running;
  } finally {
    t.mock.timers.reset();
  }
};

const startGaps = (starts: number[]): number[] => starts.slice(1).map((start, index) => start - starts[index]!);

/** How many callers currently share one connection's in-flight read. */
const subscribersOf = (harness: Harness, connectionId: string, key: string): number | undefined =>
  inflightReads(harness, connectionId).get(key)?.subscribers;

/** How many times one provider operation has run, for the assertions about the shared window. */
const providerCalls = (harness: Harness, operation: string): number =>
  harness.server.calls.filter((call) => call === operation).length;

const trackVaultReads = (harness: Harness): { count: number } => {
  const read = harness.vault.get.bind(harness.vault);
  const state = { count: 0 };
  harness.vault.get = async (...args: Parameters<MediaServerSecrets["get"]>) => {
    state.count += 1;
    return read(...args);
  };
  return state;
};

const originalProofCount = (harness: Harness): number =>
  (harness.manager as unknown as { originalProofs: Map<string, unknown> }).originalProofs.size;

const liveAdmissionCount = (harness: Harness): number =>
  (harness.manager as unknown as { livePlaybackAdmissions: Map<string, unknown> }).livePlaybackAdmissions.size;

/** The ordinary detail/version window as the manager holds it. */
const metadataWindow = (harness: Harness): Map<string, { at: number; bytes: number }> =>
  (harness.manager as unknown as { metadata: Map<string, { at: number; bytes: number }> }).metadata;

/** The serialized size the ordinary detail/version window currently accounts for. */
const metadataBytes = (harness: Harness): number =>
  (harness.manager as unknown as { metadataBytes: number }).metadataBytes;

/** The one in-flight ordinary read of one connection for one operation, if there is one. */
const sharedRead = (harness: Harness, connectionId: string, operation: string): { subscribers: number } | undefined =>
  [...inflightReads(harness, connectionId)].find(([key]) => key.startsWith(`${operation}\u0000`))?.[1];

test("a connection is created enabled with a stored token and never returns the token", async () => {
  await withHarness(async (harness) => {
    const view = await connect(harness);
    assert.equal(view.enabled, true);
    assert.equal(view.status, "available");
    assert.equal(view.accountId, "user-1");
    assert.equal("token" in view, false);
    assert.equal(JSON.stringify(view).includes("token-value-1"), false);
    assert.equal((await harness.vault.references()).length, 1, "the token is in the vault, nowhere else");
    assert.deepEqual(harness.store.mediaConnections().map((connection) => connection.generation), [0]);
  });
});

test("createConnection validates every field before any network call", async () => {
  await withHarness(async (harness) => {
    const calls = harness.server.calls.length;
    for (const bad of [
      { provider: "future" },
      { name: "" },
      { baseUrl: "ftp://media.example" },
      { allowLan: "false" },
      { username: "" },
      { password: "x".repeat(1025) },
      { root: "/data" },
      { serverId: "server-1" },
      { enabled: true },
      { token: "t" },
      { secretRef: "msecret_00000000000000000000000000000001" },
    ]) {
      await assert.rejects(connect(harness, bad), (error: MediaServerError) => {
        assert.equal(error.code, "invalid-input", JSON.stringify(bad));
        return true;
      });
    }
    assert.equal(harness.server.calls.length, calls, "no request left the process");
    assert.deepEqual(harness.store.mediaConnections(), []);
  });
});

test("a duplicate remote account is refused and the just-written secret is rolled back", async () => {
  await withHarness(async (harness) => {
    await connect(harness);
    await assert.rejects(connect(harness), (error: MediaServerError) => { assert.equal(error.code, "invalid-input"); return true; });
    assert.equal(harness.store.mediaConnections().length, 1);
    assert.equal((await harness.vault.references()).length, 1, "the refused attempt left no orphan file");
  });
});

test("a revoked session refuses every admin mutation at its queued write, leaving state untouched", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const before = harness.store.mediaConnections()[0]!.secretRef;
    const snapshot = () => JSON.stringify({ connections: harness.store.mediaConnections(), libraries: harness.store.remoteLibraries() });
    const baseline = snapshot();
    const refs = (await harness.vault.references()).length;

    // One entry per request-authorized write, each revoked on its own SID at the moment its
    // mutator runs -- no secret, role or disabled change is involved.
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ["patchConnection", () => harness.manager.patchConnection(harness.admin, connection.id, { enabled: false })],
      ["createConnection", () => connect(harness, { username: "second" })],
      ["reauthenticate", () => harness.manager.reauthenticate(harness.admin, connection.id, { username: "reader", password: "new" })],
      ["attachLibrary", () => harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" })],
      ["patchLibrary", () => harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] })],
      ["deleteLibrary", () => harness.manager.deleteLibrary(harness.admin, library.id)],
      ["removeConnection", () => harness.manager.removeConnection(harness.admin, connection.id)],
      ["import", () => harness.manager.importConfiguration(harness.admin, { version: 1, connections: [], libraries: [] })],
    ];
    for (const [label, run] of attempts) {
      harness.revokeBeforeNextWrite();
      const outcome = await run().then(() => undefined, (error: unknown) => error);
      assert.ok(outcome instanceof ResourceError, `${label} must refuse a revoked session`);
      assert.equal(snapshot(), baseline, `${label} left the state untouched`);
      assert.equal((await harness.vault.references()).length, refs, `${label} left the vault untouched`);
      assert.equal(harness.store.mediaConnections()[0]!.secretRef, before, `${label} did not rotate the credential`);
    }
  });
});

test("shutting the manager down during a held login writes nothing and releases the login transport", async () => {
  await withHarness(async (harness) => {
    const held = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
    const entered = (() => { let signal!: () => void; const promise = new Promise<void>((resolve) => { signal = resolve; }); return { promise, signal }; })();
    harness.server.nudge = { op: "login", wait: held.wait, entered: entered.signal };
    harness.server.closed = 0;
    const creating = connect(harness, { username: "late" });
    await entered.promise;
    await harness.manager.close();
    held.release();
    await assert.rejects(creating, (error: MediaServerError) => {
      assert.ok(["closed", "cancelled"].includes(error.code), error.code);
      return true;
    });
    assert.deepEqual(harness.store.mediaConnections(), [], "nothing was installed after the shutdown");
    assert.deepEqual(await harness.vault.references(), [], "no credential was written");
    assert.ok(harness.server.closed >= 1, "the temporary login transport was closed");
  });
});

test("an abort during any preflight stage stops the read before it publishes", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const dropRuntime = () => { (harness.manager as unknown as { runtimes: Map<string, unknown> }).runtimes.delete(connection.id); };
    for (const operation of ["info", "user", "views", "directory"]) {
      // Each stage must be re-proved from scratch, so the cached session facts are dropped.
      dropRuntime();
      const held = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
      const entered = (() => { let signal!: () => void; const promise = new Promise<void>((resolve) => { signal = resolve; }); return { promise, signal }; })();
      harness.server.nudge = { op: operation, wait: held.wait, entered: entered.signal };
      const controller = new AbortController();
      const browsing = harness.manager.browseItems(harness.admin, library.id, {}, controller.signal).then(() => undefined, (error: unknown) => error);
      await entered.promise;
      controller.abort();
      held.release();
      harness.server.nudge = undefined;
      const outcome = await browsing;
      assert.ok(outcome instanceof MediaServerError, `${operation} must refuse an aborted request`);
      assert.equal(outcome.code, "cancelled", operation);
    }
  });
});

test("a one-page browse never follows a provider cursor and never scans a large library", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", []);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });

    // The provider advertises a next page; one browse request still reads exactly one page.
    harness.server.directoryOverride = (_parentId, options) => options.cursor === undefined
      ? { items: [movie("m1")], total: 3, cursor: "A" }
      : { items: [movie("m2")], total: 3 };
    const page = await harness.manager.browseItems(harness.admin, library.id, {});
    assert.deepEqual(page.items.map((item) => item.id), ["m1"]);
    assert.equal(page.total, 3);
    assert.ok(page.cursor, "a continuation cursor is offered, but the request never follows it");
    assert.equal(harness.server.calls.includes("items"), false, "the recursive items operation is never used");

    // A big library is never materialized: one bounded page comes back, not twenty rows.
    harness.server.directoryOverride = (_parentId, options) => ({
      items: Array.from({ length: 20 }, (_, index) => movie(`m${index}`, "x".repeat(300_000))).slice(0, options.limit ?? 60),
      total: 20,
    });
    const big = await harness.manager.browseItems(harness.admin, library.id, { limit: "3" });
    assert.equal(big.items.length, 3, "only the requested page is returned");
    harness.server.directoryOverride = undefined;
  });
});

test("a cached read is refused for an already-aborted request and when the abort lands mid-preflight", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    await harness.manager.browseItems(harness.admin, library.id, {});

    // The snapshot is warm and within its TTL; an aborted request still gets nothing.
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, {}, AbortSignal.abort()), { code: "cancelled" });

    const controller = new AbortController();
    const held = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
    const entered = (() => { let signal!: () => void; const promise = new Promise<void>((resolve) => { signal = resolve; }); return { promise, signal }; })();
    harness.server.nudge = { op: "directory", wait: held.wait, entered: entered.signal };
    harness.index.invalidateConnection(connection.id);
    const browsing = harness.manager.browseItems(harness.admin, library.id, {}, controller.signal);
    await entered.promise;
    controller.abort();
    held.release();
    harness.server.nudge = undefined;
    await assert.rejects(browsing, { code: "cancelled" });
  });
});

test("an imported, disabled connection can bind its first credential and then be enabled with grants", async () => {
  await withHarness(async (harness) => {
    const body = {
      version: 1,
      connections: [{ id: "mconn_0000000000000000000000000000000a", provider: "jellyfin", name: "Imported", baseUrl: "http://media.example", allowLan: false, allowLoopback: false, serverId: "server-1", accountId: "user-1" }],
      libraries: [{ id: "rlib_0000000000000000000000000000000b", connectionId: "mconn_0000000000000000000000000000000a", remoteId: "lib-1", name: "Films", type: "movie", order: 0, showOnHome: true, showInContinueWatching: true }],
    };
    const restored = await harness.manager.importConfiguration(harness.admin, body);
    const connection = restored.connections[0]!;
    const library = restored.libraries[0]!;
    assert.equal(connection.enabled, false);
    assert.equal(connection.configured, false);
    assert.deepEqual(library.allowedUsers, []);
    assert.equal((await harness.vault.references()).length, 0);
    assert.deepEqual(await harness.manager.visibleLibraries(harness.bob), [], "an imported library is invisible until granted");

    // A different account is refused before anything is bound.
    harness.server.accountId = "user-9";
    await assert.rejects(harness.manager.reauthenticate(harness.admin, connection.id, { username: "reader", password: "pw" }), { code: "identity-changed" });
    assert.equal((await harness.vault.references()).length, 0, "no credential was written by the refused attempt");
    harness.server.accountId = "user-1";

    const bound = await harness.manager.reauthenticate(harness.admin, connection.id, { username: "reader", password: "pw" });
    assert.equal(bound.configured, true);
    assert.equal(bound.enabled, false, "binding a credential does not enable the connection");
    assert.equal(bound.generation, 1);
    assert.equal((await harness.vault.references()).length, 1);

    seedLibrary(harness, "lib-1", [movie("m1")]);
    await assert.rejects(harness.manager.browseItems(harness.bob, library.id, {}), { code: "not-found" });
    const enabled = await harness.manager.patchConnection(harness.admin, connection.id, { enabled: true });
    assert.equal(enabled.enabled, true);
    await harness.manager.patchLibrary(harness.admin, library.id, { enabled: true, allowedUsers: [BOB] });
    const page = await harness.manager.browseItems(harness.bob, library.id, {});
    assert.deepEqual(page.items.map((item) => item.id), ["m1"], "the restored, re-authenticated library is usable");
    assert.notEqual(harness.store.mediaConnections()[0]!.id, body.connections[0]!.id, "the export handle stayed a reference");
  });
});

test("an unknown stored provider is unavailable and never listed to members", async () => {
  const connection = {
    id: "mconn_0000000000000000000000000000000a",
    provider: "future",
    name: "Future",
    baseUrl: "http://plex.example",
    allowLan: false,
    allowLoopback: false,
    serverId: "server-1",
    accountId: "user-1",
    enabled: true,
    generation: 0,
    secretRef: `msecret_${"a".repeat(32)}`,
    addedAt: "2026-01-01T00:00:00.000Z",
  };
  const library = {
    id: "rlib_0000000000000000000000000000000b",
    connectionId: connection.id,
    remoteId: "lib-1",
    name: "Films",
    type: "movie",
    enabled: true,
    order: 0,
    allowedUsers: [BOB],
    showOnHome: true,
    showInContinueWatching: true,
  };
  await withHarness(async (harness) => {
    assert.deepEqual(await harness.manager.visibleLibraries(harness.bob), []);
    const listed = await harness.manager.listConnections(harness.admin);
    assert.equal(listed.connections[0]?.provider, "future");
    assert.equal(listed.connections[0]?.status, "unavailable");
  }, { connections: [connection], libraries: [library] });
});

test("grant and visibility changes bump the ordinary grantees' permission stamps", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const version = () => harness.store.users().find((user) => user.id === BOB)!.permissionsVersion;
    const start = version();
    assert.equal(start, 0);

    await harness.manager.patchLibrary(harness.admin, library.id, { order: 5 });
    assert.equal(version(), start, "a reorder is not a permission change");
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    assert.equal(version(), start + 1, "granting a library is a permission change");
    await harness.manager.patchLibrary(harness.admin, library.id, { enabled: false });
    assert.equal(version(), start + 2, "hiding a library is a permission change");
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    assert.equal(version(), start + 3, "disabling the connection is a permission change");
    await harness.manager.patchConnection(harness.admin, connection.id, { name: "Renamed" });
    assert.equal(version(), start + 3, "a rename is not a permission change");
    await harness.manager.removeConnection(harness.admin, connection.id);
    assert.equal(version(), start + 4, "removing the connection is a permission change");

    const fresh = await connect(harness, { username: "again" });
    seedLibrary(harness, "lib-2", [movie("m2")]);
    await harness.manager.attachLibrary(harness.admin, fresh.id, { remoteId: "lib-2" });
    assert.equal(version(), start + 4, "an attachment grants nobody and bumps nobody");
  });
});

test("a demotion in flight refuses the write and rolls the fresh secret back", async () => {
  await withHarness(async (harness) => {
    harness.demoteOnNextWrite();
    await assert.rejects(connect(harness), ForbiddenError);
    assert.deepEqual(harness.store.mediaConnections(), []);
    assert.deepEqual(await harness.vault.references(), [], "the uncommitted token was removed");
  });
});

test("a revoked request guard stops the write and the discovery result", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    await assert.rejects(harness.manager.discoverLibraries(harness.bob, connection.id), ForbiddenError, "a member is not an administrator");
    await assert.rejects(harness.manager.listConnections(harness.bob), ForbiddenError);
    harness.revoke();
    await assert.rejects(harness.manager.visibleLibraries(harness.bob), ResourceError, "a revoked session fails the captured request guard");
    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), ResourceError);
  });
});

test("reauthentication replaces the secret, bumps the generation and queues the old reference", async () => {
  await withHarness(async (harness) => {
    const created = await connect(harness);
    const before = harness.store.mediaConnections()[0]!.secretRef;
    const updated = await harness.manager.reauthenticate(harness.admin, created.id, { username: "reader", password: "new-password" });
    assert.equal(updated.generation, 1);
    const after = harness.store.mediaConnections()[0]!.secretRef;
    assert.notEqual(after, before);
    assert.deepEqual(harness.store.mediaSecretCleanup(), [], "the drained queue is empty after a successful removal");
    const refs = await harness.vault.references();
    assert.deepEqual(refs, [after as string], "only the new reference remains");
  });
});

test("a changed identity during reauthentication is refused and keeps the old binding", async () => {
  await withHarness(async (harness) => {
    const created = await connect(harness);
    const before = harness.store.mediaConnections()[0]!.secretRef;
    harness.server.accountId = "someone-else";
    await assert.rejects(harness.manager.reauthenticate(harness.admin, created.id, { username: "reader", password: "new" }), { code: "identity-changed" });
    assert.equal(harness.store.mediaConnections()[0]!.secretRef, before);
    assert.deepEqual(await harness.vault.references(), [before as string], "no new secret was written");
    harness.server.accountId = "user-1";
  });
});

test("removing a connection logs out its stored token exactly once after the state change", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const observed: number[] = [];
    harness.server.logoutObserver = () => { observed.push(harness.store.mediaConnections().length); };
    await harness.manager.removeConnection(harness.admin, connection.id);
    assert.deepEqual(harness.server.logoutCalls, ["token-value-1"]);
    assert.deepEqual(observed, [0], "the token is revoked only after the connection is gone");
  });
});

test("removing a connection does not send its stored token to a changed server identity", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const calls = harness.server.calls.length;
    harness.server.serverId = "server-2";

    await harness.manager.removeConnection(harness.admin, connection.id);

    assert.deepEqual(harness.server.calls.slice(calls), ["info"]);
    assert.deepEqual(harness.server.logoutCalls, []);
    assert.deepEqual(harness.store.mediaConnections(), []);
  });
});

test("a removal whose identity read fails skips logout and still completes locally", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.errors.info = new MediaServerError("unavailable", "the identity read failed");

    await harness.manager.removeConnection(harness.admin, connection.id);

    assert.deepEqual(harness.server.logoutCalls, []);
    assert.deepEqual(harness.store.mediaConnections(), []);
  });
});

test("a removal that never lands logs out nothing", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    await assert.rejects(harness.manager.removeConnection(harness.admin, `mconn_${"0".repeat(32)}`), { code: "not-found" });
    harness.revokeBeforeNextWrite();
    await assert.rejects(harness.manager.removeConnection(harness.admin, connection.id), ResourceError);
    assert.deepEqual(harness.server.logoutCalls, []);
    assert.equal(harness.store.mediaConnections().length, 1);
  });
});

test("a successful reauthentication logs out nothing: the server replaces the same device's session", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.token = "token-value-2";
    await harness.manager.reauthenticate(harness.admin, connection.id, { username: "reader", password: "new" });
    assert.deepEqual(harness.server.logoutCalls, []);
    const stored = harness.store.mediaConnections()[0]!;
    const token = await harness.vault.get({
      connectionId: stored.id, provider: stored.provider, serverId: stored.serverId, accountId: stored.accountId,
    }, stored.secretRef as string);
    assert.equal(token, "token-value-2", "the new token stays live");
  });
});

test("a stale reauthentication logs out nothing and keeps the old token", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.token = "token-value-2";
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "login", wait: held.promise, entered: () => entered.resolve() };
    const pending = harness.manager.reauthenticate(harness.admin, connection.id, { username: "reader", password: "new" });
    await entered.promise;
    await harness.store.update((state) => {
      state.mediaConnections![0]!.generation += 1;
    });
    held.resolve();
    harness.server.nudge = undefined;
    await assert.rejects(pending, { code: "stale-generation" });
    assert.deepEqual(harness.server.logoutCalls, []);
    const stored = harness.store.mediaConnections()[0]!;
    const token = await harness.vault.get({
      connectionId: stored.id, provider: stored.provider, serverId: stored.serverId, accountId: stored.accountId,
    }, stored.secretRef as string);
    assert.equal(token, "token-value-1", "the old token still works");
  });
});

test("a creation refused after login logs out the new token without changing the error", async () => {
  await withHarness(async (harness) => {
    await connect(harness);
    harness.server.token = "token-value-2";
    harness.server.logoutErrorFor = () => new MediaServerError("unavailable", "the logout failed");
    await assert.rejects(connect(harness, { username: "second" }), { code: "invalid-input" });
    assert.deepEqual(harness.server.logoutCalls, ["token-value-2"]);
    assert.equal(harness.store.mediaConnections().length, 1);
  });
});

test("a settings restore logs out every replaced token", async () => {
  await withHarness(async (harness) => {
    harness.server.token = "token-a";
    await connect(harness);
    harness.server.accountId = "user-2";
    harness.server.token = "token-b";
    await connect(harness, { username: "second" });
    const exported = harness.manager.exportConfiguration(harness.admin);
    await harness.manager.restoreSettingsConfiguration(harness.admin, exported, () => undefined);
    assert.deepEqual([...harness.server.logoutCalls].sort(), ["token-a", "token-b"]);
  });
});

test("an additive import logs out nothing", async () => {
  await withHarness(async (harness) => {
    await connect(harness);
    const result = await harness.manager.importConfiguration(harness.admin, {
      version: 1,
      connections: [{
        id: "mconn_0000000000000000000000000000000a", provider: "jellyfin", name: "Other",
        baseUrl: "http://other.example", allowLan: false, allowLoopback: false, serverId: "server-2", accountId: "user-2",
      }],
      libraries: [],
    });
    assert.equal(result.connections.length, 2, "the existing connection stays live");
    assert.deepEqual(harness.server.logoutCalls, []);
  });
});

test("a hanging logout is bounded by the configured cap", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const held = deferred();
    harness.server.logoutWait = held.promise;
    const started = Date.now();
    await harness.manager.removeConnection(harness.admin, connection.id);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1_000, `the removal waited ${elapsed}ms`);
    assert.deepEqual(harness.store.mediaConnections(), []);
    held.resolve();
    await tick();
  }, { logoutTimeoutMs: 50 });
});

test("a failed logout is best effort and never logs the token", async () => {
  const logDir = await mkdtemp(path.join(tmpdir(), "media-manager-logout-"));
  await initLogger(logDir);
  try {
    await withHarness(async (harness) => {
      const connection = await connect(harness);
      harness.server.logoutErrorFor = (token) => new MediaServerError("unavailable", `rejected ${token}`);
      await harness.manager.removeConnection(harness.admin, connection.id);
      assert.deepEqual(harness.store.mediaConnections(), []);
      await flushLog();
      const logs = await readLog();
      assert.ok(logs.includes("A media-server token could not be logged out"));
      assert.equal(logs.includes("token-value-1"), false);
    });
  } finally {
    await rm(logDir, { recursive: true, force: true });
  }
});

test("member reads are scoped by grant, actor and library, and 404 the same way", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1", "Alien"), movie("m2", "Aliens")]);
    seedLibrary(harness, "lib-2", [movie("m3", "Nope")]);
    const one = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const two = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-2" });
    await harness.manager.patchLibrary(harness.admin, one.id, { allowedUsers: [BOB] });

    const visible = await harness.manager.visibleLibraries(harness.bob);
    assert.deepEqual(visible.map((library) => library.id), [one.id]);
    assert.equal(JSON.stringify(visible).includes("allowedUsers"), false);
    assert.equal(JSON.stringify(visible).includes("server-1"), false);
    assert.equal(JSON.stringify(visible).includes("media.example"), false);

    await assert.rejects(harness.manager.browseItems(harness.bob, two.id, {}), { code: "not-found" }, "a library with no grant reads as missing");
    await assert.rejects(harness.manager.browseItems(harness.bob, "rlib_00000000000000000000000000000009", {}), { code: "not-found" });
    await assert.rejects(harness.manager.browseItems(harness.carol, one.id, {}), { code: "not-found" });

    const page = await harness.manager.browseItems(harness.bob, one.id, {});
    assert.deepEqual(page.items.map((item) => item.id), ["m1", "m2"]);
    assert.equal(page.total, 2);
    // The administrator sees both libraries, and neither is limited by a grant.
    const adminPage = await harness.manager.browseItems(harness.admin, two.id, {});
    assert.deepEqual(adminPage.items.map((item) => item.id), ["m3"]);
    assert.equal(harness.store.mediaConnections().length, 1);
    assert.deepEqual(harness.store.remoteLibraries().find((library) => library.id === two.id)?.allowedUsers, []);
  });
});

test("browse supports search, type and a bounded canonical cursor", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1", "Alien"), movie("m2", "Aliens"), { id: "s1", name: "Alien Nation", type: "series", providerIds: {} }]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });

    const searched = await harness.manager.browseItems(harness.admin, library.id, { search: "alien" });
    assert.equal(searched.total, 3);
    const movies = await harness.manager.browseItems(harness.admin, library.id, { search: "alien", type: "movie" });
    assert.deepEqual(movies.items.map((item) => item.id), ["m1", "m2"]);
    assert.equal(movies.total, 2, "the total counts after the filter");

    const first = await harness.manager.browseItems(harness.admin, library.id, { limit: "1" });
    assert.deepEqual(first.items.map((item) => item.id), ["m1"]);
    assert.ok(first.cursor);
    const second = await harness.manager.browseItems(harness.admin, library.id, { limit: "1", cursor: first.cursor });
    assert.deepEqual(second.items.map((item) => item.id), ["m2"]);

    // A cursor is bound to its actor and its library.
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    await assert.rejects(harness.manager.browseItems(harness.bob, library.id, { limit: "1", cursor: first.cursor }), { code: "stale-generation" });
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, { limit: "0" }), { code: "invalid-input" });
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, { limit: "201" }), { code: "invalid-input" });
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, { unknown: "1" }), { code: "invalid-input" });
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, { type: "book" }), { code: "invalid-input" });
  });
});

test("a grant removed while a scan is in flight publishes nothing", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    const adminPage = await harness.manager.browseItems(harness.admin, library.id, {});
    assert.equal(adminPage.total, 1);

    const held = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
    harness.server.nudge = { op: "items", wait: held.wait };
    harness.index.invalidateConnection(connection.id);
    // The handler is attached before the write lands, so a refusal is never an unhandled rejection.
    const browsing = harness.manager.browseItems(harness.bob, library.id, {})
      .then(() => undefined, (error: unknown) => error);
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [] });
    held.release();
    const outcome = await browsing;
    assert.ok(outcome instanceof MediaServerError, "the revoked grant publishes nothing");
    assert.ok(["not-found", "stale-generation"].includes(outcome.code), outcome.code);
  });
});

test("permission is re-checked live: an upstream 401 marks reauthentication, 403 and 404 do not", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    harness.server.detailOf["m1"] = movie("m1");
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    await harness.manager.browseItems(harness.admin, library.id, {});

    harness.server.errors.directory = new MediaServerError("forbidden", "nope", 403);
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, {}), { code: "forbidden" });
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "available", "a content 403 changes no status");

    delete harness.server.errors.directory;
    harness.server.errors.user = new MediaServerError("authentication-required", "401", 401);
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, {}), { code: "authentication-required" });
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "reauthentication-required");
    delete harness.server.errors.user;

    // A 401 from a page, a detail or an ancestor call revokes the runtime too, not only the
    // preflight: the cached token is no longer usable for any operation.
    for (const operation of ["directory", "detail", "ancestors"]) {
      harness.server.errors[operation] = new MediaServerError("authentication-required", "401", 401);
      const attempt = operation === "directory"
        ? harness.manager.browseItems(harness.admin, library.id, {})
        : harness.manager.itemDetail(harness.admin, library.id, "m1");
      await assert.rejects(attempt, { code: "authentication-required" });
      assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "reauthentication-required", operation);
      delete harness.server.errors[operation];
    }
  });
});

test("a dead credential is refused locally and probed once after five minutes", async () => {
  let now = 0;
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const vaultReads = trackVaultReads(harness);
    harness.server.errors.user = new MediaServerError("authentication-required", "401", 401);
    dropRuntime(harness, connection.id);

    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), { code: "authentication-required" });
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "reauthentication-required");

    const calls = harness.server.calls.length;
    const reads = vaultReads.count;
    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), { code: "authentication-required" });
    assert.equal(harness.server.calls.length, calls, "a refused read never reaches the provider");
    assert.equal(vaultReads.count, reads, "a refused read never opens the vault");

    delete harness.server.errors.user;
    now = 5 * 60_000;
    const info = providerCalls(harness, "info");
    const readsBeforeProbe = vaultReads.count;
    const outcomes = await Promise.allSettled([
      harness.manager.discoverLibraries(harness.admin, connection.id),
      harness.manager.discoverLibraries(harness.admin, connection.id),
    ]);
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    const refused = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    assert.equal(refused?.reason.code, "authentication-required");
    assert.equal(providerCalls(harness, "info"), info + 1, "two concurrent reads let exactly one probe through");
    assert.equal(vaultReads.count, readsBeforeProbe + 1, "the refused concurrent read never opens the vault");
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "available");
  }, { clock: () => now, deadSessionProbeMs: 5 * 60_000 });
});

test("reauthentication lifts a local refusal immediately", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.errors.user = new MediaServerError("authentication-required", "401", 401);
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), { code: "authentication-required" });
    delete harness.server.errors.user;

    const updated = await harness.manager.reauthenticate(harness.admin, connection.id, { username: "reader", password: "new-password" });
    assert.notEqual(updated.generation, connection.generation);
    assert.equal(updated.status, "available");

    const info = providerCalls(harness, "info");
    await harness.manager.discoverLibraries(harness.admin, connection.id);
    assert.equal(providerCalls(harness, "info"), info + 1, "the new generation is not held by the old status");
  }, { clock: () => 0, deadSessionProbeMs: 5 * 60_000 });
});

test("a session that started before a 401 cannot clear the refusal it raced", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    dropRuntime(harness, connection.id);
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "views", wait: held.promise, entered: () => entered.resolve() };
    const older = harness.manager.discoverLibraries(harness.admin, connection.id);
    await entered.promise;
    (harness.manager as unknown as { markReauthentication(record: unknown): void }).markReauthentication(harness.store.mediaConnections()[0]);
    harness.server.nudge = undefined;
    held.resolve();
    await older;
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "reauthentication-required");
    const calls = harness.server.calls.length;
    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), { code: "authentication-required" });
    assert.equal(harness.server.calls.length, calls, "the refusal still holds the next read locally");
  }, { clock: () => 0, deadSessionProbeMs: 5 * 60_000 });
});

test("a probe abandoned before the server answered hands its window back", async () => {
  let now = 0;
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.errors.user = new MediaServerError("authentication-required", "401", 401);
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), { code: "authentication-required" });
    delete harness.server.errors.user;
    now = 5 * 60_000;

    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => entered.resolve() };
    const abort = new AbortController();
    const abandoned = harness.manager.discoverLibraries(harness.admin, connection.id, abort.signal);
    await entered.promise;
    abort.abort();
    harness.server.nudge = undefined;
    held.resolve();
    await assert.rejects(abandoned);

    const info = providerCalls(harness, "info");
    await harness.manager.discoverLibraries(harness.admin, connection.id);
    assert.equal(providerCalls(harness, "info"), info + 1, "the next read is the probe, not a local refusal");
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "available");
  }, { clock: () => now, deadSessionProbeMs: 5 * 60_000 });
});

test("an identity change is refused locally", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    await harness.manager.discoverLibraries(harness.admin, connection.id);
    const vaultReads = trackVaultReads(harness);

    const calls = harness.server.calls.length;
    harness.server.serverId = "server-2";
    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), { code: "identity-changed" });
    assert.deepEqual(harness.server.calls.slice(calls), ["info"], "the token was never sent after the identity changed");
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "identity-changed");

    const refusedCalls = harness.server.calls.length;
    const reads = vaultReads.count;
    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), { code: "identity-changed" });
    assert.equal(harness.server.calls.length, refusedCalls, "a refused read never reaches the provider");
    assert.equal(vaultReads.count, reads, "a refused read never opens the vault");
  }, { clock: () => 0, deadSessionProbeMs: 5 * 60_000 });
});

test("account policy gates the read: disabled, no playback and unsupported restrictions fail closed", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });

    harness.server.policy.disabled = true;
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, {}), { code: "unavailable" });
    harness.server.policy.disabled = false;

    harness.server.policy.mediaPlayback = false;
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, {}), { code: "forbidden" });
    harness.server.policy.mediaPlayback = true;

    harness.server.policy.hasAdditionalRestrictions = true;
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, {}), { code: "unsupported-policy" });
    harness.server.policy.hasAdditionalRestrictions = false;

    harness.server.policy.allFolders = false;
    harness.server.policy.folderIds = ["another-library"];
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, {}), { code: "forbidden" });
    harness.server.policy.folderIds = ["lib-1"];
    dropRuntime(harness, connection.id);
    const page = await harness.manager.browseItems(harness.admin, library.id, {});
    assert.equal(page.total, 1);
    harness.server.policy.allFolders = true;
    harness.server.policy.folderIds = [];
    harness.server.policy.bitrateLimit = 50_000_000;
    harness.server.policy.streamLimit = 10;
    dropRuntime(harness, connection.id);
    assert.equal((await harness.manager.browseItems(harness.admin, library.id, {})).total, 1);
  });
});

test("a library missing from the current views reads as not found", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    harness.server.libraries = [];
    dropRuntime(harness, connection.id);
    await assert.rejects(harness.manager.browseItems(harness.admin, library.id, {}), { code: "not-found" });
  });
});

test("detail requires proof of ancestry and refuses a guessed item", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", []);
    harness.server.detailOf["m1"] = movie("m1");
    harness.server.ancestorsOf["m1"] = ["lib-1"];
    harness.server.detailOf["other"] = movie("other");
    harness.server.ancestorsOf["other"] = ["lib-9"];
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });

    const detail = await harness.manager.itemDetail(harness.admin, library.id, "m1");
    assert.equal(detail.item.id, "m1");
    assert.equal(detail.capabilities.downloadToDevice, false);
    await assert.rejects(harness.manager.itemDetail(harness.admin, library.id, "other"), { code: "not-found" });
    await assert.rejects(harness.manager.itemDetail(harness.admin, library.id, "../etc"), { code: "invalid-input" });
  });
});

test("itemEpisodes is one parent-scoped page of the proven parent's episodes", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const season = { id: "season-1", name: "Season 1", type: "season" as const, providerIds: {}, parentId: "series-1" };
    const series = { id: "series-1", name: "Show", type: "series" as const, providerIds: {} };
    harness.server.libraries = [{ id: "lib-1", name: "Shows", type: "series" }];
    harness.server.items["lib-1"] = [series, season];
    harness.server.directories["season-1"] = [
      episode("e1", { seriesId: "series-1", parentId: "season-1", season: 1, episode: 1 }),
      episode("e2", { parentId: "season-1", season: 1, episode: 2 }),
    ];
    harness.server.directories["series-1"] = [episode("e1", { seriesId: "series-1", parentId: "season-1", season: 1, episode: 1 })];
    for (const item of [series, season]) harness.server.ancestorsOf[item.id] = ["lib-1"];
    harness.server.detailOf["series-1"] = series;
    harness.server.detailOf["season-1"] = season;
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });

    const bySeason = await harness.manager.itemEpisodes(harness.admin, library.id, "season-1", {});
    assert.deepEqual(bySeason.items.map((item) => item.id), ["e1", "e2"], "a season lists its own episode page");
    const bySeries = await harness.manager.itemEpisodes(harness.admin, library.id, "series-1", {});
    assert.deepEqual(bySeries.items.map((item) => item.id), ["e1"], "a series lists its own episode page");
    assert.equal(harness.server.directoryCalls.at(-1)?.options.overviews, undefined, "a grid stays small");
    await harness.manager.itemEpisodes(harness.admin, library.id, "series-1", {}, undefined, { overviews: true });
    assert.equal(harness.server.directoryCalls.at(-1)?.options.overviews, true);
    await assert.rejects(harness.manager.itemEpisodes(harness.admin, library.id, "unknown", {}), { code: "not-found" });
  });
});

test("the network lane queues beyond four and admin mutations never queue behind each other", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const held = deferred();
    let entered = 0;
    const four = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => { entered += 1; if (entered === 4) four.resolve(); } };
    const running = [0, 1, 2, 3].map(() => harness.manager.discoverLibraries(harness.admin, connection.id));
    const queued = harness.manager.discoverLibraries(harness.admin, connection.id);
    await four.promise;
    await until(() => netQueueLength(harness) === 1);
    let settled = false;
    void queued.then(() => { settled = true; }, () => { settled = true; });
    await tick();
    assert.equal(settled, false, "a fifth network call waits in the queue instead of being refused");
    assert.equal(harness.server.calls.filter((call) => call === "info").length, 4, "only four operations are live");
    assert.equal(netQueueLength(harness), 1, "the fifth call is the one waiting");
    held.resolve();
    harness.server.nudge = undefined;
    await Promise.all([...running, queued]);

    const login = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
    harness.server.nudge = { op: "login", wait: login.wait };
    harness.server.accountId = "user-9";
    const creating = connect(harness, { username: "second-reader" });
    const simultaneous = harness.manager.patchConnection(harness.admin, connection.id, { name: "Other" });
    login.release();
    harness.server.nudge = undefined;
    await assert.rejects(simultaneous, { code: "busy" }, "a second admin mutation is refused immediately");
    await creating;
    harness.server.accountId = "user-1";
  }, { coalesceReads: false });
});

test("a queued network request is removed and cancelled the moment its caller aborts", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const held = deferred();
    let entered = 0;
    const four = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => { entered += 1; if (entered === 4) four.resolve(); } };
    const running = [0, 1, 2, 3].map(() => harness.manager.discoverLibraries(harness.admin, connection.id));
    const settledRunning = Promise.allSettled(running);
    const controller = new AbortController();
    let settledQueued: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await four.promise;
      const readCredential = harness.vault.get.bind(harness.vault);
      harness.vault.get = async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return readCredential(...args);
      };
      const queued = harness.manager.discoverLibraries(harness.admin, connection.id, controller.signal);
      settledQueued = Promise.allSettled([queued]);
      const deadline = Date.now() + 5000;
      while (netQueueLength(harness) < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
      assert.equal(netQueueLength(harness), 1, "the request reached the queue");
      controller.abort();
      await assert.rejects(queued, { code: "cancelled" });
      assert.equal(netQueueLength(harness), 0, "the aborted entry left the queue at once");
    } finally {
      controller.abort();
      held.resolve();
      harness.server.nudge = undefined;
      await settledRunning;
      await settledQueued;
    }
    for (const result of await settledRunning) assert.equal(result.status, "fulfilled");
  }, { coalesceReads: false });
});

test("closing the manager rejects a queued network request", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const held = deferred();
    let entered = 0;
    const four = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => { entered += 1; if (entered === 4) four.resolve(); } };
    const running = [0, 1, 2, 3].map(() => harness.manager.discoverLibraries(harness.admin, connection.id));
    const settledRunning = Promise.allSettled(running);
    await four.promise;
    const queued = harness.manager.discoverLibraries(harness.admin, connection.id);
    // Attached before close. assert.rejects waits a microtask before it listens, and a
    // rejection in that gap fails the test even when the assertion would have passed.
    const queuedResult = queued.then(
      () => ({ rejected: false as const }),
      (error: MediaServerError) => ({ rejected: true as const, error }),
    );
    const deadline = Date.now() + 5000;
    while (netQueueLength(harness) < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(netQueueLength(harness), 1, "the request reached the queue");
    const closing = harness.manager.close();
    const outcome = await queuedResult;
    assert.equal(outcome.rejected, true);
    if (outcome.rejected) assert.ok(["closed", "cancelled"].includes(outcome.error.code), outcome.error.code);
    held.resolve();
    harness.server.nudge = undefined;
    await closing;
    await settledRunning;
    assert.equal(netQueueLength(harness), 0, "no waiter is left behind after a close");
    assert.equal(netActive(harness), 0, "every reserved slot was released");
  }, { coalesceReads: false });
});

test("the pending queue refuses a request beyond its 128-waiter bound", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const held = deferred();
    let entered = 0;
    const four = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => { entered += 1; if (entered === 4) four.resolve(); } };
    const running = [0, 1, 2, 3].map(() => harness.manager.discoverLibraries(harness.admin, connection.id));
    await four.promise;
    const waiting = Array.from({ length: 128 }, () => harness.manager.discoverLibraries(harness.admin, connection.id));
    const deadline = Date.now() + 5000;
    while (netQueueLength(harness) < 128 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.equal(netQueueLength(harness), 128, "the queue fills to its bound");
    await assert.rejects(harness.manager.discoverLibraries(harness.admin, connection.id), { code: "busy" }, "one beyond the bound is refused");
    held.resolve();
    harness.server.nudge = undefined;
    await Promise.all([...running, ...waiting]);
  }, { coalesceReads: false });
});

test("removing a connection queues and drains its secret, never touching a live one", async () => {
  await withHarness(async (harness) => {
    const first = await connect(harness);
    harness.server.accountId = "user-2";
    const second = await connect(harness);
    harness.server.accountId = "user-1";
    await harness.manager.removeConnection(harness.admin, first.id);
    const live = harness.store.mediaConnections().map((connection) => connection.secretRef);
    assert.deepEqual(live, [harness.store.mediaConnections()[0]!.secretRef]);
    assert.deepEqual(harness.store.mediaSecretCleanup(), []);
    assert.deepEqual(await harness.vault.references(), [harness.store.mediaConnections()[0]!.secretRef as string]);
    assert.equal(second.enabled, true);
  });
});

const reconcile = async (state: unknown | undefined, run: (harness: {
  vault: MediaServerSecrets;
  trackerSecrets: TrackerSecrets;
  trackerRef: string;
  manager: MediaServerManager;
  store: Store;
}) => Promise<void>) => {
  const root = await mkdtemp(path.join(tmpdir(), "media-reconcile-"));
  try {
    const keyFile = path.join(root, "secret.key");
    await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
    if (state !== undefined) {
      await mkdir(path.join(root, "data"), { recursive: true });
      await writeFile(path.join(root, "data", "state.json"), JSON.stringify(state));
    }
    const vault = new MediaServerSecrets(path.join(root, "vault"), keyFile);
    await vault.put({ connectionId: "mconn_00000000000000000000000000000001", provider: "jellyfin", serverId: "s", accountId: "a" }, "orphan");
    await mkdir(path.join(root, "data"), { recursive: true, mode: 0o700 });
    const trackerSecrets = new TrackerSecrets(path.join(root, "data", "tracker-secrets"), keyFile);
    const trackerRef = await trackerSecrets.put(
      { userId: "usr_00000001", provider: "trakt", serviceUserId: "trakt-user" },
      JSON.stringify({ accessToken: "access", refreshToken: "refresh", expiresAt: "2026-01-01T00:00:00.000Z" }),
    );
    const store = new Store(path.join(root, "data"), root);
    await store.load();
    const server = new FakeServer();
    const manager = new MediaServerManager(store, vault, { providerFactory: () => stubProvider(server), transportFactory: (_kind) => stubTransport(server), networkStartIntervalMs: 0 });
    await manager.initialize();
    await run({ vault, trackerSecrets, trackerRef, manager, store });
    await manager.close();
  } finally { await rm(root, { recursive: true, force: true }); }
};

const legacyState = { schemaVersion: 3, addons: [], settings: {}, defaultsInstalled: true, libraries: [] };

test("startup reconciliation preserves the vault for a missing or legacy state", async () => {
  await reconcile(undefined, async ({ vault, store }) => {
    assert.equal((await vault.references()).length, 1, "a missing state preserves the vault");
    assert.equal(store.hasMediaServerState(), false);
  });
  await reconcile(legacyState, async ({ vault, store }) => {
    assert.equal(store.hasPersistedState(), true);
    assert.equal(store.hasMediaServerState(), false, "a state that never knew media-server fields proves nothing");
    assert.equal((await vault.references()).length, 1, "a legacy state does not authorize deleting a newer vault");
  });
});

test("media-server reconciliation leaves the tracker vault alone", async () => {
  await reconcile({ ...legacyState, mediaConnections: [], remoteLibraries: [] }, async ({ trackerSecrets, trackerRef, store }) => {
    assert.deepEqual(await trackerSecrets.references(), [trackerRef]);
    assert.deepEqual(store.mediaSecretCleanup().filter((ref) => ref === trackerRef), []);
  });
});

test("startup reconciliation collects orphans only from a state that carried media-server fields", async () => {
  await reconcile({ ...legacyState, mediaConnections: [], remoteLibraries: [] }, async ({ vault, store }) => {
    assert.equal(store.hasMediaServerState(), true);
    assert.deepEqual(await vault.references(), [], "an explicit empty media state may collect a true orphan");
  });
});

test("a missing key boots, refuses credential writes and leaves the vault alone", async () => {
  await withHarness(async (harness) => {
    await assert.rejects(connect(harness), (error: MediaServerError) => { assert.equal(error.code, "secret-key-unavailable"); return true; });
    assert.deepEqual(harness.store.mediaConnections(), []);
    assert.deepEqual(harness.store.mediaSecretCleanup(), []);
    const view = await harness.manager.listConnections(harness.admin);
    assert.equal(view.keyConfigured, false);
    assert.deepEqual(view.connections, []);
  }, { key: false });
});

test("the queue refuses a mutation when it is full rather than dropping a reference", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    await harness.store.update((state) => {
      state.mediaSecretCleanup = Array.from({ length: 2048 }, (_, index) => `msecret_${index.toString(16).padStart(32, "0")}`);
    });
    // The drain cannot delete them all (they do not exist), so they stay queued.
    await assert.rejects(harness.manager.removeConnection(harness.admin, connection.id), { code: "busy" });
    assert.equal(harness.store.mediaConnections().length, 1, "the connection stays when its cleanup cannot be queued");
    assert.equal(harness.store.mediaSecretCleanup().length, 2048);
  });
});

test("export carries metadata only; import is additive, disabled and unguarded-by-grant", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    const exported = harness.manager.exportConfiguration(harness.admin);
    const wire = JSON.stringify(exported);
    assert.equal(wire.includes("msecret_"), false);
    assert.equal(wire.includes("allowedUsers"), false);
    assert.equal(wire.includes("secretRef"), false);
    assert.equal(wire.includes("generation"), false);
    assert.equal(wire.includes(connection.id), true, "the export keeps the handle as a reference");

    const body = {
      version: 1,
      connections: [{ id: "mconn_0000000000000000000000000000000a", provider: "jellyfin", name: "Other", baseUrl: "http://other.example", allowLan: false, allowLoopback: false, serverId: "server-2", accountId: "user-2" }],
      libraries: [{ id: "rlib_0000000000000000000000000000000b", connectionId: "mconn_0000000000000000000000000000000a", remoteId: "lib-9", name: "Other films", type: "movie", order: 0, showOnHome: true, showInContinueWatching: true }],
    };
    const restored = await harness.manager.importConfiguration(harness.admin, body);
    assert.equal(restored.connections.length, 2);
    assert.equal(restored.libraries.length, 2);
    const imported = restored.connections.find((candidate) => candidate.accountId === "user-2")!;
    assert.notEqual(imported.id, body.connections[0]!.id, "a restored handle is fresh, the exported one is only a reference");
    assert.equal(imported.enabled, false);
    assert.equal(imported.status, "disabled");
    assert.deepEqual(restored.libraries.find((entry) => entry.connectionId === imported.id)?.allowedUsers, []);
  });
});

test("a non-administrator cannot reach any administration method", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const attempts: Array<Promise<unknown>> = [
      harness.manager.createConnection(harness.bob, { provider: "jellyfin", name: "x", baseUrl: "http://media.example", allowLan: false, allowLoopback: false, username: "u", password: "p" }),
      harness.manager.patchConnection(harness.bob, connection.id, { name: "x" }),
      harness.manager.removeConnection(harness.bob, connection.id),
      harness.manager.reauthenticate(harness.bob, connection.id, { username: "u", password: "p" }),
      harness.manager.discoverLibraries(harness.bob, connection.id),
      harness.manager.attachLibrary(harness.bob, connection.id, { remoteId: "lib-1" }),
      harness.manager.deleteLibrary(harness.bob, "rlib_00000000000000000000000000000001"),
      harness.manager.importConfiguration(harness.bob, { version: 1, connections: [], libraries: [] }),
    ];
    for (const attempt of attempts) await assert.rejects(attempt, ForbiddenError);
    assert.throws(() => harness.manager.exportConfiguration(harness.bob), ForbiddenError);
    assert.equal(harness.store.mediaConnections().length, 1);
  });
});

test("deleteLibrary removes only the local attachment and forgets its snapshot", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    await harness.manager.browseItems(harness.admin, library.id, {});
    await harness.manager.deleteLibrary(harness.admin, library.id);
    assert.deepEqual(harness.store.remoteLibraries(), []);
    assert.equal(harness.store.mediaConnections().length, 1, "the connection is untouched");
    const refs = await readdir(path.join(harness.dir, "vault"));
    assert.equal(refs.length, 1, "no remote call removed a credential");
  });
});

test("the connection runtime cache is reused for one generation and rebuilt after a change", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    await harness.manager.browseItems(harness.admin, library.id, {});
    harness.server.closed = 0;
    await harness.manager.browseItems(harness.admin, library.id, {});
    assert.equal(harness.server.closed, 0, "the transport is reused within one generation and secret reference");
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    assert.ok(harness.server.closed > 0, "a generation change closes the cached transport");
    const view = await harness.manager.listConnections(harness.admin);
    assert.equal(view.connections[0]!.status, "disabled");
    assert.equal(view.connections[0]!.enabled, false);
  });
});

const until = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("the awaited condition was never reached");
};

const deferred = <T = void>(): { promise: Promise<T>; resolve: (value: T) => void } => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
};

/** Forget one connection's cached runtime so the next read re-proves the session facts. */
const dropRuntime = (harness: Harness, connectionId: string): void => {
  (harness.manager as unknown as { runtimes: Map<string, unknown> }).runtimes.delete(connectionId);
};

const seedPlayable = async (harness: Harness, itemId = "m1") => {
  const connection = await connect(harness);
  harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "movie" });
  const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
  harness.server.detailOf[itemId] = { id: itemId, name: "Movie", type: "movie", providerIds: {} };
  harness.server.ancestorsOf[itemId] = ["lib-1"];
  harness.server.versionsOf[itemId] = [{ id: "v1", name: "1080p", container: "mkv" }];
  return { connection, library };
};

const refFor = (harness: Harness, connectionId: string, libraryId: string, itemId: string, mediaSourceId: string, user: UserRecord = admin): RemoteContentRef => {
  const connection = harness.store.mediaConnections().find((candidate) => candidate.id === connectionId)!;
  const sealed = sealRemoteContent({
    provider: connection.provider, serverId: connection.serverId, accountId: connection.accountId,
    itemId, connectionId: connection.id, libraryId, generation: connection.generation, mediaSourceId,
    owner: { userId: user.id, sid: `${user.id}-sid`, expiresAt: Date.now() + 3_600_000, secretStamp: remoteSecretStamp(user.secret) },
  });
  return openRemoteContent(sealed)!;
};

const downloadRefFor = (harness: Harness, connectionId: string, libraryId: string, itemId: string, mediaSourceId: string, user: UserRecord = admin): RemoteDownloadReference => {
  const connection = harness.store.mediaConnections().find((candidate) => candidate.id === connectionId)!;
  return canonicalRemoteDownloadReference({
    schemaVersion: 1,
    ownerUserId: user.id,
    connectionId: connection.id,
    libraryId,
    generation: connection.generation,
    provider: connection.provider,
    serverId: connection.serverId,
    accountId: connection.accountId,
    itemId,
    mediaSourceId,
  });
};

test("itemVersions returns ordinary file versions with the verified identity and no address", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const result = await harness.manager.itemVersions(harness.admin, library.id, "m1");
    assert.equal(result.item.id, "m1");
    assert.deepEqual(result.versions.map((version) => version.id), ["v1"]);
    assert.equal(result.identity.provider, "jellyfin");
    assert.equal(result.identity.itemId, "m1");
    assert.equal(result.connectionId, connection.id);
    assert.equal(result.libraryId, library.id);
    assert.equal(result.generation, connection.generation);
    assert.equal(result.libraryName, "Library lib-1");
    assert.equal(JSON.stringify(result).includes("media-server:"), false);
  });
});

test("itemVersions rejects a non-playable item and an item from a sibling library", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    harness.server.detailOf["series-1"] = { id: "series-1", name: "Show", type: "series", providerIds: {} };
    harness.server.ancestorsOf["series-1"] = ["lib-1"];
    await assert.rejects(harness.manager.itemVersions(harness.admin, library.id, "series-1"), { code: "invalid-input" });
    harness.server.detailOf["sibling"] = { id: "sibling", name: "Elsewhere", type: "movie", providerIds: {} };
    harness.server.ancestorsOf["sibling"] = ["lib-other"];
    await assert.rejects(harness.manager.itemVersions(harness.admin, library.id, "sibling"), { code: "not-found" });
  });
});

test("itemDetail refuses an item whose inLibrary proof is false", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    harness.server.ancestorsOf["m1"] = ["lib-other"];
    await assert.rejects(harness.manager.itemDetail(harness.admin, library.id, "m1"), { code: "not-found" });
  });
});

test("readArtwork refuses an item whose inLibrary proof is false", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    harness.server.ancestorsOf["m1"] = ["lib-other"];
    await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "m1", "Primary"), { code: "not-found" });
  });
});

test("readSubtitle refuses an item whose inLibrary proof is false", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.ancestorsOf["m1"] = ["lib-other"];
    const ref = { ...refFor(harness, connection.id, library.id, "m1", "v1"), subtitleIndex: 0 };
    await assert.rejects(harness.manager.readSubtitle(harness.admin, ref), { code: "not-found" });
  });
});

test("revalidateOriginal refuses an item whose inLibrary proof is false", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.ancestorsOf["m1"] = ["lib-other"];
    await assert.rejects(
      harness.manager.revalidateOriginal(harness.admin, refFor(harness, connection.id, library.id, "m1", "v1")),
      { code: "not-found" },
    );
  });
});

test("fresh guard kinds prove the account at every playback and copy guard checkpoint", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness, { provider: "plex" });
    harness.server.libraries.push({
      id: "lib-1",
      name: "Library lib-1",
      type: "movie",
      uuid: "11111111-1111-4111-8111-111111111111",
    });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    harness.server.detailOf.m1 = movie("m1");
    harness.server.ancestorsOf.m1 = ["lib-1"];
    harness.server.versionsOf.m1 = [{ id: "v1", name: "1080p", container: "mkv" }];
    harness.server.original = { status: 200 };
    harness.server.policy.contentDownloading = true;
    await harness.manager.itemVersions(harness.admin, library.id, "m1");

    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const download = downloadRefFor(harness, connection.id, library.id, "m1", "v1");
    let proofs = providerCalls(harness, "user");
    const prove = () => {
      const before = proofs;
      proofs = providerCalls(harness, "user");
      assert.equal(proofs, before + 1);
    };

    await harness.manager.revalidateOriginal(harness.admin, ref);
    prove();
    await (await harness.manager.openOriginal(harness.admin, ref, { method: "GET" })).body?.cancel();
    prove();
    await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing", mediaSourceId: "v1", playSessionId: "a".repeat(32),
      positionTicks: 1, isPaused: false,
    });
    prove();
    await harness.manager.revalidateDownloadOriginal(harness.admin, download);
    prove();
    await (await harness.manager.openDownloadOriginal(harness.admin, download, { method: "GET" })).body?.cancel();
    prove();
  }, {
    capabilities: (kind) => ({
      ...MEDIA_SERVER_CAPABILITIES[kind],
      ready: true,
      freshGuardFacts: kind === "plex",
    }),
  });
});

test("Plex guards reuse the session facts between periods instead of proving the account per range", async () => {
  // Each proof costs Plex an identity read and two ownership probes, and a player asks for many
  // ranges a minute: the shared 30-second session window is the guard period the spec names.
  await withHarness(async (harness) => {
    const connection = await connect(harness, { provider: "plex" });
    harness.server.libraries.push({
      id: "lib-1",
      name: "Library lib-1",
      type: "movie",
      uuid: "11111111-1111-4111-8111-111111111111",
    });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    harness.server.detailOf.m1 = movie("m1");
    harness.server.ancestorsOf.m1 = ["lib-1"];
    harness.server.versionsOf.m1 = [{ id: "v1", name: "1080p", container: "mkv" }];
    harness.server.original = { status: 200 };
    await harness.manager.itemVersions(harness.admin, library.id, "m1");
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const before = providerCalls(harness, "user");
    await harness.manager.revalidateOriginal(harness.admin, ref);
    await (await harness.manager.openOriginal(harness.admin, ref, { method: "GET" })).body?.cancel();
    await (await harness.manager.openOriginal(harness.admin, ref, { method: "GET" })).body?.cancel();
    assert.equal(providerCalls(harness, "user"), before);
  }, {
    capabilities: (kind) => ({ ...MEDIA_SERVER_CAPABILITIES[kind], ready: true }),
  });
});

test("a cached-facts kind adds no account proof to a guard tick", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    await harness.manager.browseItems(harness.admin, library.id, {});
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const before = providerCalls(harness, "user");
    await harness.manager.revalidateOriginal(harness.admin, ref);
    await harness.manager.revalidateOriginal(harness.admin, ref);
    assert.equal(providerCalls(harness, "user"), before);
  });
});

test("openOriginal refuses an item whose inLibrary proof is false", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.ancestorsOf["m1"] = ["lib-other"];
    harness.server.original = { status: 200 };
    await assert.rejects(
      harness.manager.openOriginal(harness.admin, refFor(harness, connection.id, library.id, "m1", "v1"), { method: "GET" }),
      { code: "not-found" },
    );
    assert.equal(harness.server.originalCalls, 0);
  });
});

test("openDownloadOriginal refuses an item whose inLibrary proof is false", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.policy.contentDownloading = true;
    dropRuntime(harness, connection.id);
    harness.server.ancestorsOf["m1"] = ["lib-other"];
    harness.server.original = { status: 200 };
    const reference = downloadRefFor(harness, connection.id, library.id, "m1", "v1");
    await assert.rejects(
      harness.manager.openDownloadOriginal(harness.admin, reference, { method: "GET" }),
      { code: "not-found" },
    );
    assert.equal(harness.server.originalCalls, 0);
  });
});

test("reportPlayback sends a visible library's report through the provider", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 12_345_678,
      isPaused: false,
    });
    assert.deepEqual(harness.server.playbackReports, [{
      token: harness.server.token,
      itemId: "m1",
      report: {
        kind: "playing",
        mediaSourceId: "v1",
        playSessionId: "a".repeat(32),
        positionTicks: 12_345_678,
        isPaused: false,
      },
    }]);
  });
});

test("reportPlayback refuses a stale playing source and an invisible library without a provider report", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    await assert.rejects(harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing",
      mediaSourceId: "missing",
      playSessionId: "a".repeat(32),
      positionTicks: 0,
      isPaused: false,
    }), { code: "not-found" });
    await assert.rejects(harness.manager.reportPlayback(harness.bob, library.id, "m1", {
      kind: "progress",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 1,
      isPaused: false,
      eventName: "TimeUpdate",
    }), { code: "not-found" });
    assert.deepEqual(harness.server.playbackReports, []);
  });
});

test("progress reports do not read the version list", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    const before = providerCalls(harness, "versions");
    await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "progress",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 1,
      isPaused: true,
      eventName: "Pause",
    });
    assert.equal(providerCalls(harness, "versions"), before);
    assert.equal(harness.server.playbackReports[0]!.report.kind, "progress");
  });
});

test("a provider without playback methods admits direct play and skips progress reports", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    harness.server.versionsOf["m1"] = [{ id: "v1", bitrate: 6_000_000 }];

    const used = await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 0,
      isPaused: false,
    });
    assert.equal(used, undefined);
    assert.equal(liveAdmissionCount(harness), 1);
    assert.equal(providerCalls(harness, "playbackInfo"), 0);
    assert.deepEqual(harness.server.playbackReports, []);

    const before = harness.server.calls.length;
    await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "progress",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 1,
      isPaused: false,
      eventName: "TimeUpdate",
    });
    assert.equal(harness.server.calls.length, before, "a missing report method performs no upstream call");

    harness.server.versionsOf["m1"] = [];
    const connectionId = harness.store.mediaConnections()[0]!.id;
    dropRuntime(harness, connectionId);
    (harness.manager as unknown as { dropMetadata(connectionId: string): void }).dropMetadata(connectionId);
    await assert.rejects(harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 0,
      isPaused: false,
    }), { code: "not-found" });
  }, { omitPlaybackMethods: true });
});

test("a refused playback start sends no upstream playing report", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    harness.server.playbackInfoOf["m1"] = { mediaSources: [], errorCode: "NotAllowed" };
    await assert.rejects(harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 0,
      isPaused: false,
    }), { code: "playback-not-allowed" });
    assert.deepEqual(harness.server.playbackReports, []);
    assert.equal(providerCalls(harness, "report-playing"), 0);
  });
});

test("a playing report can admit its id without creating an original proof", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedPlayable(harness);
    const providerSession = "b".repeat(32);
    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", bitrate: 8_000_000, supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
      playSessionId: providerSession,
    };
    const used = await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 0,
      isPaused: false,
    });
    assert.equal(used, providerSession);
    assert.equal(harness.server.playbackReports[0]!.report.playSessionId, providerSession);
    assert.equal(originalProofCount(harness), 0);
    assert.equal(liveAdmissionCount(harness), 1);
  });
});

test("revalidateOriginal requires the named source version and the owning actor", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const good = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.revalidateOriginal(harness.admin, good);
    harness.server.versionsOf["m1"] = [{ id: "v2" }];
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, good), { code: "not-found" });
    const otherOwner = { ...good, owner: { ...good.owner, userId: bob.id } };
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, otherOwner), { status: 404 });
  });
});

test("playback admission runs before the original open and a refusal leaves no proof or byte request", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 200 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");

    harness.server.playbackInfoOf["m1"] = { mediaSources: [], errorCode: "NotAllowed" };
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET" }), { code: "playback-not-allowed" });
    assert.equal(harness.server.originalCalls, 0);
    assert.equal(originalProofCount(harness), 0);

    harness.server.playbackInfoOf["m1"] = { mediaSources: [], errorCode: "NoCompatibleStream" };
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET" }), { code: "no-compatible-stream" });
    assert.equal(harness.server.originalCalls, 0);

    harness.server.playbackInfoOf["m1"] = { mediaSources: [], errorCode: "RateLimitExceeded" };
    await assert.rejects(
      harness.manager.openOriginal(harness.admin, ref, { method: "GET" }),
      { code: "rate-limited", status: 429, retryAfterMs: 30_000 },
    );
    assert.equal(harness.server.originalCalls, 0);

    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "other", supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
    };
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET" }), { code: "not-found" });
    assert.equal(harness.server.originalCalls, 0);

    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
      playSessionId: "b".repeat(32),
    };
    const response = await harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await response.body?.cancel();
    const order = ["versions", "playbackInfo", "original"].map((operation) => harness.server.calls.indexOf(operation));
    assert.deepEqual(order, [...order].sort((left, right) => left - right));
    assert.ok(order.every((index) => index >= 0));
  });
});

test("shared playback preparation asks PlaybackInfo before writing the proof", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.itemVersions(harness.admin, library.id, "m1");
    await harness.manager.revalidateOriginal(harness.admin, ref, undefined, { shared: true });
    assert.equal(providerCalls(harness, "playbackInfo"), 1);
    assert.equal(originalProofCount(harness), 1);
    assert.equal(liveAdmissionCount(harness), 1);
    assert.equal(harness.server.playbackInfoCalls[0]!.options.isPlayback, true);
  });
});

test("a refused original admission leaves no proof or live playback admission", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    harness.server.playbackInfoOf["m1"] = { mediaSources: [], errorCode: "NotAllowed" };
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, ref), { code: "playback-not-allowed" });
    assert.equal(originalProofCount(harness), 0);
    assert.equal(liveAdmissionCount(harness), 0);
    assert.equal(harness.server.originalCalls, 0);
  });
});

test("a PlaybackInfo rate limit keeps the next original request off the upstream transport", async () => {
  const fake = rateLimitedTransport();
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");

    await assert.rejects(
      harness.manager.openOriginal(harness.admin, ref, { method: "GET" }),
      { code: "rate-limited", status: 429, retryAfterMs: 30_000 },
    );
    assert.equal(fake.playbackInfoCalls(), 1);
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET" }), { code: "rate-limited" });
    assert.equal(fake.playbackInfoCalls(), 1);
    assert.equal(fake.originalCalls(), 0);
  }, { providerFactory: createMediaServerProvider, transportFactory: (_kind) => fake.transport });
});

test("an accepted playback source stores its bitrate and provider session for the original and start report", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const providerSession = "b".repeat(32);
    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", bitrate: 8_000_000, supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
      playSessionId: providerSession,
    };
    harness.server.policy.bitrateLimit = 8_000_000;
    harness.server.original = { status: 200 };
    dropRuntime(harness, connection.id);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");

    const response = await harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await response.body?.cancel();
    assert.equal(harness.server.originalRequests[0]!.playSessionId, providerSession);
    assert.equal(providerCalls(harness, "playbackInfo"), 1);
    assert.equal(harness.server.playbackInfoCalls[0]!.options.isPlayback, true);

    const range = await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    await range.body?.cancel();
    assert.equal(providerCalls(harness, "playbackInfo"), 1, "a second range within the proof window asks no admission question");
    assert.equal(harness.server.originalRequests[1]!.playSessionId, providerSession);

    const used = await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing",
      mediaSourceId: "v1",
      playSessionId: "c".repeat(32),
      positionTicks: 0,
      isPaused: false,
    });
    assert.equal(used, providerSession);
    assert.equal(harness.server.playbackReports[0]!.report.playSessionId, providerSession);
    assert.equal(providerCalls(harness, "playbackInfo"), 1, "the proof window is reused");
  });
});

test("a source above the account limit or without direct play is refused before the original open", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.policy.bitrateLimit = 8_000_000;
    harness.server.original = { status: 200 };
    dropRuntime(harness, connection.id);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");

    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", bitrate: 9_000_000, supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
    };
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET" }), { code: "bitrate-limit" });

    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", supportsDirectPlay: false, supportsDirectStream: true, supportsTranscoding: true }],
    };
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET" }), { code: "no-compatible-stream" });
    assert.equal(harness.server.originalCalls, 0);
    assert.equal(originalProofCount(harness), 0);
  });
});

test("an omitted provider session keeps the local fallback and adds no stream query", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 200 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const response = await harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await response.body?.cancel();
    assert.equal(Object.hasOwn(harness.server.originalRequests[0]!, "playSessionId"), false);

    const used = await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing",
      mediaSourceId: "v1",
      playSessionId: "a".repeat(32),
      positionTicks: 0,
      isPaused: false,
    });
    assert.equal(used, undefined);
    assert.equal(harness.server.playbackReports[0]!.report.playSessionId, "a".repeat(32));
  });
});

test("a range after the original proof expires reuses the live provider session", async () => {
  let now = 0;
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const providerSession = "b".repeat(32);
    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
      playSessionId: providerSession,
    };
    harness.server.original = { status: 200 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");

    const first = await harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await first.body?.cancel();
    now = 31_000;
    const later = await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    await later.body?.cancel();

    assert.equal(originalProofCount(harness), 1, "the later range writes a fresh original proof");
    assert.equal(providerCalls(harness, "playbackInfo"), 1);
    assert.equal(harness.server.originalRequests[1]!.playSessionId, providerSession);
  }, { clock: () => now });
});

test("connection invalidation drops the live provider session", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 200 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const response = await harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await response.body?.cancel();
    assert.equal(liveAdmissionCount(harness), 1);

    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    assert.equal(liveAdmissionCount(harness), 0);
  });
});

test("signing an account out drops its live provider sessions", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 200 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const response = await harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await response.body?.cancel();
    assert.equal(liveAdmissionCount(harness), 1);

    harness.manager.forgetPlaybackAdmissions(ADA);
    assert.equal(liveAdmissionCount(harness), 0);
  });
});

test("download original admission asks PlaybackInfo but emits no playing report", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.policy.contentDownloading = true;
    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", bitrate: 9_000_000, supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
      playSessionId: "d".repeat(32),
    };
    harness.server.original = { status: 200 };
    dropRuntime(harness, connection.id);
    const reference = downloadRefFor(harness, connection.id, library.id, "m1", "v1");

    const response = await harness.manager.openDownloadOriginal(harness.admin, reference, { method: "GET" });
    await response.body?.cancel();
    assert.equal(providerCalls(harness, "playbackInfo"), 1);
    assert.equal(harness.server.playbackInfoCalls[0]!.options.isPlayback, false);
    assert.equal(harness.server.originalRequests[0]!.playSessionId, undefined);
    assert.equal(providerCalls(harness, "report-playing"), 0);
  });
});

test("a successful stopped report clears the source proof so a later playback obtains a fresh id", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 200 };
    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
      playSessionId: "e".repeat(32),
    };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const first = await harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await first.body?.cancel();
    await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "playing", mediaSourceId: "v1", playSessionId: "a".repeat(32), positionTicks: 0, isPaused: false,
    });
    await harness.manager.reportPlayback(harness.admin, library.id, "m1", {
      kind: "stopped", mediaSourceId: "v1", playSessionId: "e".repeat(32), positionTicks: 1, isPaused: false,
    });
    assert.equal(originalProofCount(harness), 0);
    assert.equal(liveAdmissionCount(harness), 0);
    assert.equal(providerCalls(harness, "playbackInfo"), 1);

    harness.server.playbackInfoOf["m1"] = {
      mediaSources: [{ id: "v1", supportsDirectPlay: true, supportsDirectStream: false, supportsTranscoding: false }],
      playSessionId: "f".repeat(32),
    };
    const second = await harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await second.body?.cancel();
    assert.equal(providerCalls(harness, "playbackInfo"), 2);
    assert.equal(harness.server.originalRequests[1]!.playSessionId, "f".repeat(32));
  });
});

test("openOriginal returns the original response only while everything is current", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 206, headers: { "content-range": "bytes 0-1/2" } };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const response = await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(response.status, 206);
    assert.equal(harness.server.originalCalls, 1);
  });
});

test("stream opens refuse unknown and above-limit bitrates but allow the limit itself", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    for (const [itemId, bitrate] of [["m2", 7_000_000], ["m3", 9_000_000], ["m4", undefined]] as const) {
      harness.server.detailOf[itemId] = movie(itemId);
      harness.server.ancestorsOf[itemId] = ["lib-1"];
      harness.server.versionsOf[itemId] = bitrate === undefined
        ? [{ id: `v-${itemId}` }]
        : [{ id: `v-${itemId}`, bitrate }];
    }
    harness.server.versionsOf["m1"] = [{ id: "v1", bitrate: 8_000_000 }];
    harness.server.policy.bitrateLimit = 8_000_000;
    harness.server.original = { status: 200 };
    dropRuntime(harness, connection.id);

    for (const [itemId, sourceId] of [["m1", "v1"], ["m2", "v-m2"]] as const) {
      const allowed = await harness.manager.openOriginal(harness.admin, refFor(harness, connection.id, library.id, itemId, sourceId), { method: "GET" });
      await allowed.body?.cancel();
    }

    const before = harness.server.originalCalls;
    for (const [itemId, sourceId] of [["m3", "v-m3"], ["m4", "v-m4"]] as const) {
      await assert.rejects(
        harness.manager.openOriginal(harness.admin, refFor(harness, connection.id, library.id, itemId, sourceId), { method: "GET" }),
        { code: "bitrate-limit" },
      );
    }
    assert.equal(harness.server.originalCalls, before, "a refused stream never reaches the byte transport");
  });
});

test("download paths allow above-limit originals and their proofs never satisfy a stream", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    for (const itemId of ["m1", "m2"]) {
      harness.server.detailOf[itemId] = movie(itemId);
      harness.server.ancestorsOf[itemId] = ["lib-1"];
      harness.server.versionsOf[itemId] = [{ id: `v-${itemId}`, bitrate: 9_000_000 }];
    }
    harness.server.policy.bitrateLimit = 8_000_000;
    harness.server.policy.contentDownloading = true;
    harness.server.original = { status: 200 };
    dropRuntime(harness, connection.id);

    const firstRef = refFor(harness, connection.id, library.id, "m1", "v-m1");
    const firstDownload = downloadRefFor(harness, connection.id, library.id, "m1", "v-m1");
    await harness.manager.revalidateDownloadOriginal(harness.admin, firstDownload);
    await assert.rejects(harness.manager.openOriginal(harness.admin, firstRef, { method: "GET" }), { code: "bitrate-limit" });
    const downloaded = await harness.manager.openOriginal(harness.admin, firstRef, { method: "GET" }, undefined, { download: true });
    await downloaded.body?.cancel();
    const opened = await harness.manager.openDownloadOriginal(harness.admin, firstDownload, { method: "GET" });
    await opened.body?.cancel();

    const secondRef = refFor(harness, connection.id, library.id, "m2", "v-m2");
    await harness.manager.revalidateOriginal(harness.admin, secondRef, undefined, { download: true });
    await assert.rejects(harness.manager.openOriginal(harness.admin, secondRef, { method: "GET" }), { code: "bitrate-limit" });
  });
});

test("shared playback preparation applies the live stream bitrate limit", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.versionsOf["m1"] = [{ id: "v1", bitrate: 9_000_000 }];
    harness.server.policy.bitrateLimit = 8_000_000;
    dropRuntime(harness, connection.id);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.itemVersions(harness.admin, library.id, "m1");
    await assert.rejects(
      harness.manager.revalidateOriginal(harness.admin, ref, undefined, { shared: true }),
      { code: "bitrate-limit" },
    );
    await assert.rejects(
      harness.manager.openOriginal(harness.admin, ref, { method: "GET" }),
      { code: "bitrate-limit" },
    );
  });
});

test("a stream limit refuses a second source before its byte request and admits it after release", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.detailOf["m2"] = movie("m2");
    harness.server.ancestorsOf["m2"] = ["lib-1"];
    harness.server.versionsOf["m2"] = [{ id: "v2" }];
    harness.server.policy.streamLimit = 1;
    harness.server.original = { status: 200 };
    dropRuntime(harness, connection.id);

    const first = await harness.manager.openOriginal(harness.admin, refFor(harness, connection.id, library.id, "m1", "v1"), { method: "GET" });
    const bytes = harness.server.originalCalls;
    await assert.rejects(
      harness.manager.openOriginal(harness.admin, refFor(harness, connection.id, library.id, "m2", "v2"), { method: "GET" }),
      { code: "busy" },
    );
    assert.equal(harness.server.originalCalls, bytes);
    await first.body!.cancel();
    const second = await harness.manager.openOriginal(harness.admin, refFor(harness, connection.id, library.id, "m2", "v2"), { method: "GET" });
    await second.body!.cancel();
  });
});

test("stream slots count users separately and downloads against the same connection limit", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    harness.server.detailOf["m2"] = movie("m2");
    harness.server.ancestorsOf["m2"] = ["lib-1"];
    harness.server.versionsOf["m2"] = [{ id: "v2" }];
    harness.server.policy.streamLimit = 2;
    harness.server.policy.contentDownloading = true;
    harness.server.original = { status: 200 };
    dropRuntime(harness, connection.id);

    const first = await harness.manager.openOriginal(harness.admin, refFor(harness, connection.id, library.id, "m1", "v1"), { method: "GET" });
    const second = await harness.manager.openOriginal(harness.bob, refFor(harness, connection.id, library.id, "m1", "v1", bob), { method: "GET" });
    const download = downloadRefFor(harness, connection.id, library.id, "m2", "v2");
    const bytes = harness.server.originalCalls;
    await assert.rejects(harness.manager.openDownloadOriginal(harness.admin, download, { method: "GET" }), { code: "busy" });
    assert.equal(harness.server.originalCalls, bytes);
    await second.body!.cancel();
    const admitted = await harness.manager.openDownloadOriginal(harness.admin, download, { method: "GET" });
    await admitted.body?.cancel();
    await first.body!.cancel();
  });
});

test("display-only library edits keep live sources and browse cursors usable", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.items["lib-1"] = [movie("m1"), movie("m2")];
    harness.server.original = { status: 206 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const first = await harness.manager.browseItems(harness.admin, library.id, { limit: "1" });
    assert.ok(first.cursor);
    const generation = harness.store.mediaConnections()[0]!.generation;
    const closed = harness.server.closed;
    await harness.manager.patchLibrary(harness.admin, library.id, {
      name: "Renamed library", order: 8, showOnHome: false, showInContinueWatching: false,
    });
    assert.equal(harness.store.mediaConnections()[0]!.generation, generation);
    assert.equal(harness.server.closed, closed, "a display edit keeps the active transport alive");
    const second = await harness.manager.browseItems(harness.admin, library.id, { limit: "1", cursor: first.cursor });
    assert.deepEqual(second.items.map((item) => item.id), ["m2"]);
    const original = await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(original.status, 206);
    await original.body?.cancel();
  });
});

test("openOriginal cancels the body when the generation changes while headers are awaited", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 200 };
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const gate = deferred();
    harness.server.nudge = { op: "original", wait: gate.promise, entered };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const pending = harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await reached;
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    gate.resolve();
    await assert.rejects(pending, (error: MediaServerError) => ["stale-generation", "not-found"].includes(error.code));
    assert.equal(harness.server.originalCancelled, 1, "the body was cancelled, not handed over");
  });
});

test("openOriginal refuses a revoked preflight without touching the transport", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const gate = deferred();
    harness.server.nudge = { op: "versions", wait: gate.promise, entered };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    const pending = harness.manager.openOriginal(harness.admin, ref, { method: "GET" });
    await reached;
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    gate.resolve();
    await assert.rejects(pending, (error: MediaServerError) => ["stale-generation", "not-found"].includes(error.code));
    assert.equal(harness.server.originalCalls, 0, "no bytes were requested");
  });
});

test("a 401 from the original transport invalidates the connection and notifies the invalidator", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const scopes: unknown[] = [];
    harness.manager.setContentInvalidator(async (scope) => { scopes.push(scope); });
    harness.server.original = { error: new MediaServerError("authentication-required", "reauthentication required") };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET" }), { code: "authentication-required" });
    assert.deepEqual(scopes, [{ connectionId: connection.id }]);
    const view = await harness.manager.listConnections(harness.admin);
    assert.equal(view.connections[0]!.status, "reauthentication-required");
  });
});

test("original proof: a second open inside the window does not repeat the preflight", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 206 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1);
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 1);
    assert.equal(harness.server.originalCalls, 2);
  });
});

test("original proof: a cached open does not extend the window", async () => {
  let now = 1_800_000_000_000;
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 206 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    now += 20_000;
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1, "a cached open inside the window repeats no preflight");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 1);
    assert.equal(harness.server.originalCalls, 2);
    now += 10_001;
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 2, "past thirty seconds the preflight is proved again");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 2);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 2);
    assert.equal(harness.server.originalCalls, 3);
  }, { clock: () => now });
});

test("original proof: a successful revalidation lets the next open skip the preflight", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 206 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.revalidateOriginal(harness.admin, ref);
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1);
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 1);
    assert.equal(harness.server.originalCalls, 1);
  });
});

test("original proof: a failed revalidation drops the proof", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 206 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.revalidateOriginal(harness.admin, ref);
    harness.server.versionsOf["m1"] = [{ id: "v2" }];
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, ref), { code: "not-found" });
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" }), { code: "not-found" });
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 3);
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 3);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 3);
    assert.equal(harness.server.originalCalls, 0, "the dropped proof never reached the transport");
  });
});

test("original proof: revalidation is never served from the proof", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.revalidateOriginal(harness.admin, ref);
    await harness.manager.revalidateOriginal(harness.admin, ref);
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 2);
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 2);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 2);
    assert.equal(harness.server.originalCalls, 0);
  });
});

test("original proof: a progress save right after the playback guard re-reads nothing upstream", async () => {
  let now = 1_000_000;
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.revalidateOriginal(harness.admin, ref);
    const count = (name: string) => harness.server.calls.filter((call) => call === name).length;
    assert.deepEqual([count("detail"), count("ancestors"), count("versions")], [1, 1, 1]);

    now += 20_000;
    await harness.manager.itemDetail(harness.admin, library.id, "m1");
    const versions = await harness.manager.itemVersions(harness.admin, library.id, "m1");
    assert.deepEqual(versions.versions.map((version) => version.id), ["v1"]);
    assert.deepEqual([count("detail"), count("ancestors"), count("versions")], [1, 1, 1], "the save is served from what the guard just proved");

    now += 15_000;
    await harness.manager.itemVersions(harness.admin, library.id, "m1");
    assert.deepEqual([count("detail"), count("ancestors"), count("versions")], [2, 1, 2], "past the window the row is read again, the ancestry stays proved");
  }, { clock: () => now });
});

test("original proof: a playback preparation right after the detail asks the provider nothing more", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.itemDetail(harness.admin, library.id, "m1");
    await harness.manager.itemVersions(harness.admin, library.id, "m1");
    const count = (name: string) => harness.server.calls.filter((call) => call === name).length;
    const opened = [count("detail"), count("ancestors"), count("versions")];
    for (let check = 0; check < 4; check += 1) await harness.manager.revalidateOriginal(harness.admin, ref, undefined, { shared: true });
    assert.deepEqual([count("detail"), count("ancestors"), count("versions")], opened);
    harness.server.versionsOf["m1"] = [{ id: "v2" }];
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, ref), { code: "not-found" });
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, ref, undefined, { shared: true }), { code: "not-found" }, "a fresh check that saw the version go leaves nothing for the next shared one to reuse");
  });
});

test("original proof: a cold playback preparation costs one Detail and one PlaybackInfo when membership is already proved", async () => {
  let now = 1_000_000;
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.itemDetail(harness.admin, library.id, "m1");
    now += 60_000;
    const count = (name: string) => harness.server.calls.filter((call) => call === name).length;
    const before = [count("detail"), count("ancestors"), count("versions")];
    await harness.manager.revalidateOriginal(harness.admin, ref, undefined, { shared: true });
    await harness.manager.revalidateOriginal(harness.admin, ref, undefined, { shared: true });
    assert.deepEqual([count("detail") - before[0]!, count("ancestors") - before[1]!, count("versions") - before[2]!], [1, 0, 1]);
  }, { clock: () => now });
});

test("original proof: a failed revalidation leaves no row for the next save to reuse", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.revalidateOriginal(harness.admin, ref);
    harness.server.versionsOf["m1"] = [{ id: "v2" }];
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, ref), { code: "not-found" });
    const versions = await harness.manager.itemVersions(harness.admin, library.id, "m1");
    assert.deepEqual(versions.versions.map((version) => version.id), ["v2"]);
  });
});

test("original proof: a disabled connection is not served from a leftover proof", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 206 };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(harness.server.originalCalls, 1);
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" }));
    assert.equal(harness.server.originalCalls, 1, "the disabled connection never reached the transport");
  });
});

test("original proof: another media source is its own preflight", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { status: 206 };
    harness.server.versionsOf["m1"] = [{ id: "v1" }, { id: "v2" }];
    const first = refFor(harness, connection.id, library.id, "m1", "v1");
    const second = refFor(harness, connection.id, library.id, "m1", "v2");
    await harness.manager.openOriginal(harness.admin, first, { method: "GET", range: "bytes=0-1" });
    await harness.manager.openOriginal(harness.admin, second, { method: "GET", range: "bytes=0-1" });
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 2);
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 2);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 2);
    assert.equal(harness.server.originalCalls, 2);
  });
});

test("original proof: a membership proof is not a playback proof", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.detailOf["m1"] = artMovie("m1");
    harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    harness.server.original = { status: 206 };
    const artwork = await harness.manager.readArtwork(harness.admin, library.id, "m1", "Primary");
    await artwork.arrayBuffer();
    const detailAfterArtwork = harness.server.calls.filter((call) => call === "detail").length;
    const ancestorsAfterArtwork = harness.server.calls.filter((call) => call === "ancestors").length;
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, detailAfterArtwork + 1, "the open proves the item even though a membership proof exists");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, ancestorsAfterArtwork + 1);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 1);
    assert.equal(harness.server.originalCalls, 1);
  });
});

test("original proof: a 401 on the byte read drops the proof", async () => {
  let now = 0;
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    harness.server.original = { error: new MediaServerError("authentication-required", "reauthentication required") };
    const ref = refFor(harness, connection.id, library.id, "m1", "v1");
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" }), { code: "authentication-required" });
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "reauthentication-required");
    harness.server.original = { status: 206 };
    now = 5 * 60_000;
    await harness.manager.openOriginal(harness.admin, ref, { method: "GET", range: "bytes=0-1" });
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 2, "the second open repeats the preflight");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 2);
    assert.equal(harness.server.calls.filter((call) => call === "versions").length, 2);
    assert.equal(harness.server.originalCalls, 2, "the stub increments before it throws the configured error");
  }, { clock: () => now });
});

test("the content invalidator is registered once and awaited for scoped writes", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const scopes: unknown[] = [];
    harness.manager.setContentInvalidator(async (scope) => { scopes.push(scope); });
    assert.throws(() => harness.manager.setContentInvalidator(async () => undefined), /already registered/);
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    assert.deepEqual(scopes, [{ connectionId: connection.id }]);
    await harness.manager.patchConnection(harness.admin, connection.id, { name: "Renamed" });
    assert.equal(scopes.length, 1, "a rename does not stop playback");
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [bob.id] });
    assert.equal(scopes.length, 1, "adding a grant does not interrupt existing viewers");
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [] });
    assert.deepEqual(scopes.at(-1), { libraryId: library.id, userId: bob.id });
  });
});

test("a runtime installed by a concurrent read during a reauthentication is closed, not orphaned", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedPlayable(harness);
    const gate = deferred();
    const realRemove = harness.vault.remove.bind(harness.vault);
    let held = false;
    (harness.vault as unknown as { remove(ref: string): Promise<void> }).remove = async (ref: string) => {
      if (!held) { held = true; await gate.promise; }
      return realRemove(ref);
    };
    const reauth = harness.manager.reauthenticate(harness.admin, connection.id, { username: "reader", password: "reader-password" });
    await until(() => harness.store.mediaConnections()[0]?.generation === 1);
    // Calling this installs the new generation's runtime before it awaits the vault read.
    const read = harness.manager.discoverLibraries(harness.admin, connection.id);
    gate.resolve();
    await read;
    await reauth;
    // The old runtime was closed by the generation change, the concurrent one by the replacement.
    assert.equal(harness.server.closed, 2, "the runtime a concurrent read installed was closed");
    assert.equal((await harness.vault.references()).length, 1, "the secret vault was not disturbed");
  });
});

/** A library whose snapshot and detail reads agree, so a match can be proved and then moved. */
const seedMatchLibrary = async (harness: Harness, items: ProviderItem[]) => {
  const connection = await connect(harness);
  harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "mixed" });
  harness.server.items["lib-1"] = items;
  harness.server.catalogue = [...harness.server.catalogue, ...items];
  for (const item of items) {
    harness.server.detailOf[item.id] = item;
    harness.server.ancestorsOf[item.id] = ["lib-1"];
    if (item.seriesId !== undefined) {
      harness.server.directories[item.seriesId] ??= [];
      harness.server.directories[item.seriesId].push(item);
    }
  }
  const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
  return { connection, library };
};

/** The bytes one artwork response carries, so a streaming answer reads like an asset did. */
const imageBytes = async (response: Response): Promise<number[]> => [...new Uint8Array(await response.arrayBuffer())];

test("matchingItems proves each candidate and drops one whose metadata moved", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedMatchLibrary(harness, [
      { id: "m1", name: "Alien", type: "movie", providerIds: { imdb: "tt1" } },
      { id: "m2", name: "Aliens", type: "movie", providerIds: { imdb: "tt2" } },
      { id: "m3", name: "Alien", type: "movie", providerIds: { imdb: "tt1", tmdb: "3" } },
    ]);
    assert.deepEqual((await harness.manager.matchingItems(harness.admin, library.id, "movie", "tt1")).map((item) => item.id), ["m1", "m3"], "an exact id matches every legitimate copy");
    assert.deepEqual(await harness.manager.matchingItems(harness.admin, library.id, "movie", "NotAnId"), [], "an unsupported id is an empty answer, not an error");
    assert.deepEqual(await harness.manager.matchingItems(harness.admin, library.id, "series", "tt1"), [], "a series id without an episode number names nothing");
    // The snapshot still carries tt1, but the fresh detail now disagrees: nothing matches.
    harness.server.detailOf["m1"] = { id: "m1", name: "Alien", type: "movie", providerIds: { imdb: "tt9" } };
    assert.deepEqual((await harness.manager.matchingItems(harness.admin, library.id, "movie", "tt1")).map((item) => item.id), ["m3"], "only the copy whose metadata still agrees survives");
  });
});

test("titlesWithPerson asks only a library the account may see, under its grant", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedMatchLibrary(harness, [
      { id: "m1", name: "Alien", type: "movie", providerIds: { imdb: "tt1" } },
      { id: "m2", name: "Aliens", type: "movie", providerIds: { imdb: "tt2" } },
    ]);
    harness.server.peopleOf = { m1: ["Ada Example"] };
    assert.deepEqual((await harness.manager.titlesWithPerson(harness.admin, library.id, "Ada Example")).map((item) => item.id), ["m1"]);
    assert.deepEqual(harness.server.personCalls, [{ library: "lib-1", name: "Ada Example" }]);
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    await assert.rejects(harness.manager.titlesWithPerson(harness.carol, library.id, "Ada Example"), { code: "not-found" });
    await assert.rejects(harness.manager.titlesWithPerson(harness.bob, library.id, ""), { code: "invalid-input" });
    assert.equal(harness.server.personCalls.length, 1, "a refused lookup never reaches the server");
    assert.deepEqual((await harness.manager.titlesWithPerson(harness.bob, library.id, "Ada Example")).map((item) => item.id), ["m1"]);
  });
});

test("heldTitles asks a Plex library for its own kind of title, under its grant", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness, { provider: "plex" });
    harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "movie", uuid: "11111111-1111-4111-8111-111111111111" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    harness.server.heldIds = ["680", "1396"];
    const wanted = [
      { type: "movie" as const, tmdb: "680", imdb: "tt0110912" },
      { type: "movie" as const, tmdb: "500" },
      { type: "series" as const, tmdb: "1396" },
    ];
    assert.deepEqual(await harness.manager.heldTitles(harness.admin, library.id, wanted), [{ type: "movie", tmdb: "680" }]);
    assert.deepEqual(harness.server.heldCalls, [{ library: "lib-1", type: "movie", tmdb: ["680", "500"] }]);

    const before = harness.server.calls.length;
    assert.deepEqual(await harness.manager.heldTitles(harness.admin, library.id, [wanted[2]!]), []);
    assert.equal(harness.server.calls.length, before, "no film to look for, so not even a session check");

    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    await assert.rejects(harness.manager.heldTitles(harness.carol, library.id, wanted), { code: "not-found" });
    assert.equal(harness.server.heldCalls.length, 1, "a refused lookup never reaches the server");
    assert.deepEqual(await harness.manager.heldTitles(harness.bob, library.id, wanted), [{ type: "movie", tmdb: "680" }]);
  });
});

test("titlesWithPerson answers a Plex library with nothing and asks it nothing", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness, { provider: "plex" });
    harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "movie", uuid: "11111111-1111-4111-8111-111111111111" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    harness.server.catalogue = [movie("m1")];
    harness.server.peopleOf = { m1: ["Ada Example"] };
    const before = harness.server.calls.length;
    assert.deepEqual(await harness.manager.titlesWithPerson(harness.admin, library.id, "Ada Example"), []);
    assert.equal(harness.server.calls.length, before, "no session check, no lookup");
  });
});

test("movieIds reads every page of a Jellyfin library and leaves other providers to matchingItems", async () => {
  await withHarness(async (harness) => {
    const films: ProviderItem[] = Array.from({ length: 450 }, (_, index) => ({ id: `m${index}`, name: `Film ${index}`, type: "movie", providerIds: { imdb: `tt${1000 + index}`, tmdb: String(index + 1) } }));
    const { library } = await seedMatchLibrary(harness, [...films, { id: "s1", name: "Show", type: "series", providerIds: { imdb: "tt9" } }]);
    harness.server.pageOverride = async (options) => {
      const all = harness.server.items["lib-1"]!.filter((item) => options.includeItemTypes !== "Movie" || item.type === "movie");
      const offset = options.offset ?? 0;
      return { items: all.slice(offset, offset + (options.limit ?? 100)), total: all.length };
    };
    harness.server.calls.length = 0;
    const ids = await harness.manager.movieIds(harness.admin, library.id);
    assert.equal(ids?.size, 900);
    assert.equal(ids?.has("imdb:tt1449"), true, "a film past the first page counts");
    assert.equal(ids?.has("imdb:tt9"), false);
    assert.equal(harness.server.calls.filter((call) => call === "items").length, 3);

    harness.server.pageOverride = async (options) => ({ items: films.slice(options.offset ?? 0, (options.offset ?? 0) + (options.offset ? 199 : 200)), total: films.length });
    await assert.rejects(() => harness.manager.movieIds(harness.admin, library.id), /changed while it was read/, "a short page never passes for the whole library");
  });
});

test("matchingItems resolves an episode only through a proven series parent and a single range", async () => {
  await withHarness(async (harness) => {
    const show: ProviderItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt1" } };
    const { library } = await seedMatchLibrary(harness, [
      show,
      { id: "e1", name: "E1", type: "episode", seriesId: "show", season: 1, episode: 2, providerIds: {} },
      { id: "multi", name: "Multi", type: "episode", seriesId: "show", season: 1, episode: 4, episodeEnd: 5, providerIds: {} },
    ]);
    assert.deepEqual((await harness.manager.matchingItems(harness.admin, library.id, "series", "tt1:1:2")).map((item) => item.id), ["e1"]);
    assert.deepEqual((await harness.manager.matchingItems(harness.admin, library.id, "series", "tt1:1:4")).map((item) => item.id), ["multi"], "an episode number inside a file's own double-episode range matches");
    assert.deepEqual((await harness.manager.matchingItems(harness.admin, library.id, "series", "tt1:1:5")).map((item) => item.id), ["multi"], "both numbers a double-episode file spans match");
    harness.server.detailOf["show"] = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt9" } };
    assert.deepEqual(await harness.manager.matchingItems(harness.admin, library.id, "series", "tt1:1:2"), [], "the series proof is re-read, never trusted from the match page");
  });
});

test("matchingItems follows a long season past its first page until the episode is found", async () => {
  await withHarness(async (harness) => {
    const show: ProviderItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt1" } };
    const episodes: ProviderItem[] = Array.from({ length: 201 }, (_, index) => ({
      id: `e${index + 1}`, name: `E${index + 1}`, type: "episode", seriesId: "show", season: 1, episode: index + 1, providerIds: {},
    }));
    const { library } = await seedMatchLibrary(harness, [show, ...episodes]);
    assert.deepEqual((await harness.manager.matchingItems(harness.admin, library.id, "series", "tt1:1:201")).map((item) => item.id), ["e201"]);
    const pages = harness.server.directoryCalls.filter((call) => call.parentId === "show").length;
    harness.server.directoryCalls.length = 0;
    assert.deepEqual((await harness.manager.matchingItems(harness.admin, library.id, "series", "tt1:1:3")).map((item) => item.id), ["e3"]);
    assert.equal(pages, 2, "the second page is read because the first held no match");
    assert.equal(harness.server.directoryCalls.filter((call) => call.parentId === "show").length, 1, "a match on the first page stops there");
  });
});

test("matchedVersions returns the verified versions and bounds the stream budget", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedMatchLibrary(harness, [
      { id: "m1", name: "Alien", type: "movie", providerIds: { imdb: "tt1" } },
    ]);
    harness.server.versionsOf["m1"] = [{ id: "v1", name: "1080p" }, { id: "v2", name: "720p" }];
    const results = await harness.manager.matchedVersions(harness.admin, library.id, "movie", "tt1");
    assert.deepEqual(results.map((entry) => entry.item.id), ["m1"]);
    assert.deepEqual(results[0]!.versions.map((version) => version.id), ["v1", "v2"]);
    const many = Array.from({ length: 201 }, (_value, index) => ({ id: `v${index}` }));
    harness.server.versionsOf["m1"] = many;
    await assert.rejects(harness.manager.matchedVersions(harness.admin, library.id, "movie", "tt1"), { code: "response-too-large" });
  });
});

test("an id this app cannot match is answered before any upstream call", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedMatchLibrary(harness, [
      { id: "m1", name: "Alien", type: "movie", providerIds: { imdb: "tt1" } },
    ]);
    const before = harness.server.calls.length;
    assert.deepEqual(await harness.manager.matchingItems(harness.admin, library.id, "movie", "NotAnId"), []);
    assert.deepEqual(await harness.manager.matchedVersions(harness.admin, library.id, "series", "tt1"), [], "a series id without an episode number names nothing");
    assert.equal(harness.server.calls.length, before, "an id that names nothing reads nothing upstream");
  });
});

test("matchedVersions returns an episode whose series still carries the matched id", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedMatchLibrary(harness, [
      { id: "showA", name: "Show A", type: "series", providerIds: { imdb: "tt1" } },
      { id: "e1", name: "E1", type: "episode", seriesId: "showA", season: 1, episode: 2, providerIds: {} },
    ]);
    harness.server.versionsOf["e1"] = [{ id: "v1", name: "1080p" }];
    const results = await harness.manager.matchedVersions(harness.admin, library.id, "series", "tt1:1:2");
    assert.deepEqual(results.map((entry) => entry.item.id), ["e1"]);
    assert.deepEqual(results[0]!.versions.map((version) => version.id), ["v1"]);
  });
});

test("matchedVersions drops an episode that moved to another series while its versions were read", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedMatchLibrary(harness, [
      { id: "showA", name: "Show A", type: "series", providerIds: { imdb: "tt1" } },
      { id: "showB", name: "Show B", type: "series", providerIds: { imdb: "tt2" } },
      { id: "e1", name: "E1", type: "episode", seriesId: "showA", season: 1, episode: 2, providerIds: {} },
    ]);
    // The provider moves the episode to a different series, keeping its numbering, after the
    // match proved the first parent: the second read of the episode no longer names it.
    const first = harness.server.detailOf["e1"]!;
    let reads = 0;
    Object.defineProperty(harness.server.detailOf, "e1", {
      configurable: true,
      get: () => (reads++ === 0 ? first : { ...first, seriesId: "showB" }),
    });
    harness.server.versionsOf["e1"] = [{ id: "v1", name: "1080p" }];
    assert.deepEqual(await harness.manager.matchedVersions(harness.admin, library.id, "series", "tt1:1:2"), [],
      "an episode that left the matched series mints nothing");
  });
});

test("matchedVersions drops an episode whose series ids moved while its versions were read", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedMatchLibrary(harness, [
      { id: "showA", name: "Show A", type: "series", providerIds: { imdb: "tt1" } },
      { id: "e1", name: "E1", type: "episode", seriesId: "showA", season: 1, episode: 2, providerIds: {} },
    ]);
    // The parent proof is repeated after the versions read: a series whose ids moved in
    // between no longer names this catalogue id.
    Object.defineProperty(harness.server, "versionsOf", {
      configurable: true,
      get: () => {
        harness.server.detailOf["showA"] = { ...harness.server.detailOf["showA"]!, providerIds: { imdb: "tt9" } };
        return { e1: [{ id: "v1", name: "1080p" }] };
      },
    });
    assert.deepEqual(await harness.manager.matchedVersions(harness.admin, library.id, "series", "tt1:1:2"), []);
  });
});

test("verifyLibrary proves the live session and refuses a disabled connection", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedMatchLibrary(harness, [
      { id: "m1", name: "Alien", type: "movie", providerIds: {} },
    ]);
    await harness.manager.verifyLibrary(harness.admin, library.id);
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    await assert.rejects(harness.manager.verifyLibrary(harness.admin, library.id), { code: "not-found" });
  });
});

test("readArtwork streams bounded bytes for a fixed role and refuses other roles and items", async () => {
  await withHarness(async (harness) => {
    const { library } = await seedMatchLibrary(harness, [
      { id: "m1", name: "Alien", type: "movie", providerIds: {} },
      { id: "show", name: "Show", type: "series", providerIds: {} },
    ]);
    harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    const response = await harness.manager.readArtwork(harness.admin, library.id, "show", "Backdrop");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
    assert.deepEqual(await imageBytes(response), [1, 2, 3]);
    assert.deepEqual(harness.server.artworkRequests.at(-1), { target: { kind: "item", id: "show" }, imageType: "Backdrop" });
    await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "m1", "Logo"), { code: "invalid-input" });
    await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "missing", "Primary"), { code: "not-found" });
  });
});

test("readArtwork carries the fixed detail size to the transport and refuses any other size", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [artMovie("a1")];
    harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});

    const tile = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    await imageBytes(tile);
    assert.deepEqual(harness.server.artworkRequests.at(-1), { target: { kind: "item", id: "a1" }, imageType: "Primary" }, "a tile keeps the default request");

    const detail = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { size: "detail" });
    assert.equal(detail.status, 200);
    await imageBytes(detail);
    assert.deepEqual(harness.server.artworkRequests.at(-1), { target: { kind: "item", id: "a1" }, imageType: "Primary", size: "detail" }, "the detail size reaches the transport");

    const imagesBefore = harness.server.artworkRequests.length;
    const callsBefore = harness.server.calls.length;
    for (const size of ["wide", "Detail", "1920", "", 1920, ["detail"], { width: 1920 }, null]) {
      await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { size }), { code: "invalid-input" }, String(size));
    }
    assert.equal(harness.server.artworkRequests.length, imagesBefore, "an invalid size fetches no image bytes");
    assert.equal(harness.server.calls.length, callsBefore, "an invalid size makes no upstream call at all");
  });
});

test("an image burst never consumes the metadata lane, so it cannot delay a browse or the playback guard", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [artMovie("a1"), artMovie("a2"), artMovie("a3")];
    harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    const connection = harness.store.mediaConnections()[0]!;

    // Occupy every metadata network slot: an artwork read must not need one.
    const lane = harness.manager as unknown as { runtimes: Map<string, unknown>; net: (runtime: unknown, signal: AbortSignal, work: () => Promise<void>) => Promise<void> };
    const runtime = lane.runtimes.get(connection.id);
    const held = deferred();
    const signal = new AbortController().signal;
    let active = 0;
    const blockers = Array.from({ length: 4 }, () => lane.net(runtime, signal, async () => { active += 1; await held.promise; }));
    await until(() => active === 4);
    const before = harness.server.calls.length;
    const reads = ["a1", "a2", "a3"].map((id) => harness.manager.readArtwork(harness.admin, library.id, id, "Primary"));
    const responses = await Promise.all(reads);
    assert.ok(responses.every((response) => response.status === 200), "every image is served while the metadata lane is saturated");
    assert.equal(harness.server.calls.slice(before).filter((call) => call === "artwork").length, 3, "each image took the image lane");
    assert.equal(harness.server.calls.slice(before).filter((call) => call === "directory" || call === "detail" || call === "info").length, 0, "no metadata call was needed for a page's own ids");
    held.resolve();
    await Promise.all(blockers);
  });
});

test("a caller arriving after the identity step joins the facts read instead of proving again", async () => {
  // Opening the library sends a few requests a moment apart. The second one used to start its
  // own chain once the first chain's identity read had already settled, doubling every step.
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    (harness.manager as unknown as { runtimes: Map<string, unknown> }).runtimes.delete(connection.id);
    const before = (op: string) => harness.server.calls.filter((call) => call === op).length;
    const infos = before("info");
    const users = before("user");
    const held = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
    const entered = (() => { let signal!: () => void; const promise = new Promise<void>((resolve) => { signal = resolve; }); return { promise, signal }; })();
    harness.server.nudge = { op: "user", wait: held.wait, entered: entered.signal };
    const first = harness.manager.browseItems(harness.admin, library.id, {});
    await entered.promise;
    harness.server.nudge = undefined;
    const second = harness.manager.browseDirectory(harness.admin, library.id, {});
    for (let step = 0; step < 20; step += 1) await new Promise((resolve) => setImmediate(resolve));
    held.release();
    await Promise.all([first, second]);
    assert.equal(before("info") - infos, 1, "one identity read for both callers");
    assert.equal(before("user") - users, 1, "one account proof for both callers");
  });
});

test("session facts expire after thirty seconds and a 401 drops them at once", async () => {
  let now = 1_800_000_000_000;
  await withHarness(async (harness) => {
    const { connection, library } = await seedMatchLibrary(harness, [movie("m1", "Alien")]);
    harness.server.directories["lib-1"] = [movie("m1", "Alien")];
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(harness.server.calls.filter((call) => call === "info").length, 1, "the first read proves the identity once");
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(harness.server.calls.filter((call) => call === "info").length, 1, "a second read inside the window reuses the cached facts");
    now += 31_000;
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(harness.server.calls.filter((call) => call === "info").length, 2, "past thirty seconds the facts are proved again");
    harness.server.errors = { info: new MediaServerError("authentication-required", "revoked") };
    now += 31_000;
    await assert.rejects(harness.manager.browseDirectory(harness.admin, library.id, {}), { code: "authentication-required" });
    assert.equal((await harness.manager.listConnections(harness.admin)).connections.find((entry) => entry.id === connection.id)?.status, "reauthentication-required", "a 401 marks the connection for a fresh sign-in");
  }, { clock: () => now });
});
test("a burst of distinct artwork reads shares one live session and still proves every item", async () => {
  await withHarness(async (harness) => {
    const items = ["a1", "a2", "a3", "a4"].map((id) => artMovie(id));
    const { connection, library } = await seedMatchLibrary(harness, items);
    harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    dropRuntime(harness, connection.id);
    const before = harness.server.calls.length;
    const burst = () => harness.server.calls.slice(before);
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => entered.resolve() };
    const running = items.map((item) => harness.manager.readArtwork(harness.admin, library.id, item.id, "Primary"));
    await entered.promise;
    await until(() => subscribersOf(harness, connection.id, "identity") === items.length);
    assert.equal(burst().filter((call) => call === "info").length, 1, "one identity read stands in for the whole burst");
    assert.equal(burst().filter((call) => call === "user").length, 0, "the account read waits behind the shared identity");
    held.resolve();
    harness.server.nudge = undefined;
    const responses = await Promise.all(running);
    assert.equal(responses.length, items.length, "every distinct artwork is served");
    assert.equal(inflightReads(harness, connection.id).size, 0, "no settled read is left behind");
    assert.equal(burst().filter((call) => call === "info").length, 1, "identity is proved once");
    assert.equal(burst().filter((call) => call === "user").length, 1, "the account is read once");
    assert.equal(burst().filter((call) => call === "views").length, 1, "the library list is read once");
    assert.equal(burst().filter((call) => call === "detail").length, items.length, "each artwork still proves its own item");
    assert.equal(burst().filter((call) => call === "artwork").length, items.length, "each artwork is fetched");
  });
});

test("one subscriber's abort never cancels another caller's shared read", async () => {
  await withHarness(async (harness) => {
    const items = ["a1", "a2"].map((id) => artMovie(id));
    const { connection, library } = await seedMatchLibrary(harness, items);
    harness.server.artwork = { bytes: new Uint8Array([7]), contentType: "image/png" };
    dropRuntime(harness, connection.id);
    const before = harness.server.calls.length;
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => entered.resolve() };
    const controller = new AbortController();
    const aborted = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", controller.signal);
    const other = harness.manager.readArtwork(harness.admin, library.id, "a2", "Primary");
    await entered.promise;
    await until(() => subscribersOf(harness, connection.id, "identity") === items.length);
    assert.equal(subscribersOf(harness, connection.id, "identity"), 2, "both callers share the read");
    controller.abort();
    await assert.rejects(aborted, { code: "cancelled" });
    assert.equal(subscribersOf(harness, connection.id, "identity"), 1, "the other subscriber is untouched");
    held.resolve();
    harness.server.nudge = undefined;
    const response = await other;
    assert.equal(response.headers.get("content-type"), "image/png", "the remaining subscriber still completes");
    assert.equal(harness.server.calls.slice(before).filter((call) => call === "info").length, 1, "the shared read was never restarted");
  });
});

test("a revocation during a shared read refuses only the revoked caller", async () => {
  await withHarness(async (harness) => {
    const items = ["a1", "a2"].map((id) => artMovie(id));
    const { connection, library } = await seedMatchLibrary(harness, items);
    harness.server.artwork = { bytes: new Uint8Array([7]), contentType: "image/png" };
    dropRuntime(harness, connection.id);
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => entered.resolve() };
    let revoked = false;
    const doomed: MediaServerAuthority = {
      actor: { id: ADA, secret: admin.secret },
      assertCurrent: () => { if (revoked) throw new ResourceError(401, "AUTH_REQUIRED"); },
    };
    const failing = harness.manager.readArtwork(doomed, library.id, "a1", "Primary");
    const other = harness.manager.readArtwork(harness.admin, library.id, "a2", "Primary");
    await entered.promise;
    await until(() => subscribersOf(harness, connection.id, "identity") === items.length);
    revoked = true;
    held.resolve();
    harness.server.nudge = undefined;
    await assert.rejects(failing, ResourceError, "a revoked caller is refused after the shared await");
    const response = await other;
    assert.equal(response.headers.get("content-type"), "image/png", "the other caller still completes");
    assert.equal(harness.server.artworkRequests.length, 1, "the revoked caller fetched no artwork bytes");
  });
});

test("the last subscriber leaving cancels the shared read and a later call rereads", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedMatchLibrary(harness, [artMovie("a1")]);
    harness.server.artwork = { bytes: new Uint8Array([7]), contentType: "image/png" };
    dropRuntime(harness, connection.id);
    const before = harness.server.calls.length;
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => entered.resolve() };
    const first = new AbortController();
    const second = new AbortController();
    const a = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", first.signal);
    const b = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", second.signal);
    await entered.promise;
    await until(() => subscribersOf(harness, connection.id, "identity") === 2);
    const entry = inflightReads(harness, connection.id).get("identity");
    assert.equal(entry?.subscribers, 2);
    first.abort();
    second.abort();
    await assert.rejects(a, { code: "cancelled" });
    await assert.rejects(b, { code: "cancelled" });
    assert.equal(entry?.controller.signal.aborted, true, "the shared read was cancelled with the last subscriber");
    assert.equal(inflightReads(harness, connection.id).size, 0, "no settled entry is left behind");
    held.resolve();
    harness.server.nudge = undefined;
    const response = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    assert.equal((await imageBytes(response)).length, 1, "a later call re-proves and succeeds");
    assert.equal(harness.server.calls.slice(before).filter((call) => call === "info").length, 2, "the later call performed a fresh read");
  });
});

test("a failed shared read leaves no entry, so the next call re-proves and succeeds", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedMatchLibrary(harness, [artMovie("a1")]);
    harness.server.artwork = { bytes: new Uint8Array([7]), contentType: "image/png" };
    dropRuntime(harness, connection.id);
    harness.server.errors = { info: new MediaServerError("unavailable", "down") };
    await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary"), { code: "unavailable" });
    assert.equal(inflightReads(harness, connection.id).size, 0, "the failed read is not cached");
    harness.server.errors = {};
    const response = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    assert.equal((await imageBytes(response)).length, 1);
  });
});

test("two connections never share a live-session read", async () => {
  await withHarness(async (harness) => {
    const first = await connect(harness);
    harness.server.accountId = "user-2";
    const second = await connect(harness, { username: "second-reader" });
    harness.server.accountId = "user-1";
    const held = deferred();
    let entered = 0;
    const both = deferred();
    harness.server.nudge = { op: "info", wait: held.promise, entered: () => { entered += 1; if (entered === 2) both.resolve(); } };
    const a = harness.manager.discoverLibraries(harness.admin, first.id);
    const b = harness.manager.discoverLibraries(harness.admin, second.id);
    await both.promise;
    assert.equal(harness.server.calls.filter((call) => call === "info").length, 2, "each connection proves its own identity");
    held.resolve();
    harness.server.nudge = undefined;
    await Promise.allSettled([a, b]);
  });
});

test("upstream starts on one connection are spaced by the configured interval", async (t) => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [movie("m1")];
    harness.server.startTimes.length = 0;
    harness.server.calls.length = 0;
    await onPacingClock(t, harness, library.connectionId, () =>
      Promise.all(Array.from({ length: 8 }, () => harness.manager.browseDirectory(harness.admin, library.id, {}))));
    const times = harness.server.startTimes;
    assert.ok(times.length >= 6, `enough operations were paced (${times.length})`);
    const gaps = startGaps(times);
    assert.ok(gaps.every((gap) => gap >= 30), `starts were ${gaps.join(", ")} ms apart`);
  }, { networkStartIntervalMs: 30 });
});

test("an idle connection releases no catch-up burst", async (t) => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [movie("m1")];
    harness.server.startTimes.length = 0;
    await onPacingClock(t, harness, library.connectionId, (advance) => {
      advance(400);
      return Promise.all(Array.from({ length: 4 }, () => harness.manager.browseDirectory(harness.admin, library.id, {})));
    });
    const gaps = startGaps(harness.server.startTimes);
    assert.ok(gaps.length >= 3, `enough operations were paced (${gaps.length + 1})`);
    assert.ok(gaps.every((gap) => gap >= 40), `starts were ${gaps.join(", ")} ms apart`);
  }, { networkStartIntervalMs: 40 });
});

test("a connection's pacing queue refuses a request beyond its 128-waiter bound", async () => {
  await withHarness(async (harness) => {
    // A login is not paced, so the connection is ready before the burst; every burst caller
    // reaches the pacer with its own live-session read because the reads are not shared here.
    const connection = await connect(harness);
    const controllers = Array.from({ length: 200 }, () => new AbortController());
    // The first refusal is the event the test waits for: it happens only once the queue is full,
    // and nothing leaves the queue while the start interval holds every waiter. Waiting on a
    // polled condition instead gave up after a fixed number of timer turns, which a loaded
    // machine did not always reach (seen once in the full server suite).
    const firstRefusal = deferred();
    const outcomes = controllers.map((controller) =>
      harness.manager.discoverLibraries(harness.admin, connection.id, controller.signal).then(() => "ok", (error: unknown) => {
        if (error instanceof MediaServerError && error.code === "busy") firstRefusal.resolve();
        return error;
      }));
    let settled: PromiseSettledResult<unknown>[] = [];
    try {
      await firstRefusal.promise;
      assert.equal(pacerQueueLength(harness, connection.id), 128, "the pacing queue fills to its bound");
    } finally {
      for (const controller of controllers) controller.abort();
      settled = await Promise.allSettled(outcomes);
    }
    assert.ok(
      settled.some((result) => result.status === "fulfilled" && result.value instanceof MediaServerError && result.value.code === "busy"),
      "the arrival beyond the bound is refused",
    );
  }, { networkStartIntervalMs: 100_000, coalesceReads: false });
});

test("readSubtitle proves the exact external index and refuses an original reference", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedMatchLibrary(harness, [
      { id: "m1", name: "Alien", type: "movie", providerIds: {} },
    ]);
    harness.server.versionsOf["m1"] = [{ id: "v1", name: "1080p", externalSubtitles: [{ index: 2, language: "eng" }] }];
    harness.server.asset = { bytes: new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\nHi\n"), contentType: "application/x-subrip" };
    const ref: RemoteContentRef = {
      provider: "jellyfin", serverId: "server-1", accountId: "user-1", itemId: "m1",
      connectionId: connection.id, libraryId: library.id, generation: connection.generation, mediaSourceId: "v1", subtitleIndex: 2,
      owner: { userId: ADA, sid: "sid-1", expiresAt: Date.now() + 60_000, secretStamp: remoteSecretStamp(admin.secret) },
    };
    const asset = await harness.manager.readSubtitle(harness.admin, ref);
    assert.equal(new TextDecoder().decode(asset.bytes).includes("-->"), true);
    assert.deepEqual(harness.server.assetRequests.at(-1), { kind: "subtitle", itemId: "m1", mediaSourceId: "v1", index: 2 });
    await assert.rejects(harness.manager.readSubtitle(harness.admin, { ...ref, subtitleIndex: 3 }), { code: "not-found" }, "an index the provider no longer lists is refused");
    await assert.rejects(harness.manager.readSubtitle(harness.admin, { ...ref, subtitleIndex: undefined }), { code: "not-found" }, "an original reference is not a subtitle");
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, ref), { code: "not-found" }, "a subtitle reference never revalidates as media");
    await assert.rejects(harness.manager.openOriginal(harness.admin, ref, { method: "GET" }), { code: "not-found" });
  });
});

/** One canonical stored history row, as the personal module would have written it. */
const historyRow = (itemId: string, remoteLibraryId: string): Record<string, unknown> => ({
  key: remoteProgressKey({ provider: "jellyfin", serverId: "server-1", accountId: "user-1", itemId }),
  provider: "jellyfin", serverId: "server-1", accountId: "user-1", itemId, remoteLibraryId,
  type: "movie", name: "Alien", position: 10, duration: 100, favorite: false, watched: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const seedHistory = (harness: Harness, userId: string, rows: Record<string, unknown>) =>
  harness.store.update((state) => {
    const data = state.userData?.[userId];
    if (data) data.remoteMedia = rows;
  });

const storedRow = (harness: Harness, userId: string, itemId: string, remoteLibraryId: string) =>
  (harness.store.userData(userId).remoteMedia ?? {})[historyRow(itemId, remoteLibraryId).key as string] as
    { orphanedAt?: string; position?: number } | undefined;

test("removing a connection keeps the stored history until it is asked to forget it", async () => {
  await withHarness(async (harness) => {
    const { connection } = await seedMatchLibrary(harness, [movie("m1")]);
    await seedHistory(harness, ADA, { [historyRow("m1", "lib-1").key as string]: historyRow("m1", "lib-1") });
    await harness.manager.removeConnection(harness.admin, connection.id);
    assert.equal(typeof storedRow(harness, ADA, "m1", "lib-1")?.orphanedAt, "string", "the row stays, invisibly, with the thirty days running");
    assert.equal(harness.store.mediaConnections().length, 0);
  });
  await withHarness(async (harness) => {
    const { connection } = await seedMatchLibrary(harness, [movie("m1")]);
    await seedHistory(harness, ADA, { [historyRow("m1", "lib-1").key as string]: historyRow("m1", "lib-1") });
    await harness.manager.removeConnection(harness.admin, connection.id, undefined, { forget: true });
    assert.equal(storedRow(harness, ADA, "m1", "lib-1"), undefined, "forget deletes it at once");
  });
});

test("a removal takes only its own upstream library and refuses an option it does not know", async () => {
  await withHarness(async (harness) => {
    const { connection } = await seedMatchLibrary(harness, [movie("m1")]);
    harness.server.libraries.push({ id: "lib-2", name: "Library lib-2", type: "movie" });
    const second = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-2" });
    const first = harness.store.remoteLibraries().find((library) => library.remoteId === "lib-1")!;
    await seedHistory(harness, ADA, {
      [historyRow("m1", "lib-1").key as string]: historyRow("m1", "lib-1"),
      [historyRow("m2", "lib-2").key as string]: historyRow("m2", "lib-2"),
    });
    await harness.manager.deleteLibrary(harness.admin, first.id);
    assert.equal(typeof storedRow(harness, ADA, "m1", "lib-1")?.orphanedAt, "string", "the removed library's rows start their countdown");
    assert.equal(storedRow(harness, ADA, "m2", "lib-2")?.orphanedAt, undefined, "a library still attached is untouched");
    await assert.rejects(harness.manager.deleteLibrary(harness.admin, second.id, undefined, { nope: true }), { code: "invalid-input" });
    await assert.rejects(harness.manager.deleteLibrary(harness.admin, second.id, undefined, { forget: "yes" }), { code: "invalid-input" });
    assert.equal(harness.store.remoteLibraries().length, 1, "a refused option changes nothing");
  });
});

test("reattaching the same verified library takes its history back", async () => {
  await withHarness(async (harness) => {
    const { connection } = await seedMatchLibrary(harness, [movie("m1")]);
    const library = harness.store.remoteLibraries()[0]!;
    await seedHistory(harness, ADA, { [historyRow("m1", "lib-1").key as string]: historyRow("m1", "lib-1") });
    await harness.manager.deleteLibrary(harness.admin, library.id);
    assert.equal(typeof storedRow(harness, ADA, "m1", "lib-1")?.orphanedAt, "string");
    await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const kept = storedRow(harness, ADA, "m1", "lib-1");
    assert.equal(kept?.orphanedAt, undefined, "the countdown is gone");
    assert.equal(kept?.position, 10, "and the row itself is untouched");
  });
});

test("a settings restore replaces the remote configuration in the same write as the settings", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    const oldRef = harness.store.mediaConnections()[0]!.secretRef as string;
    const bumpedBefore = harness.store.users().find((user) => user.id === BOB)!.permissionsVersion;
    const exported = harness.manager.exportConfiguration(harness.admin);
    const revokedContent: string[] = [];
    harness.manager.setContentInvalidator(async (scope) => { if (scope.connectionId) revokedContent.push(scope.connectionId); });
    let ranMutator = 0;
    let replacementWrite: { connections: number; autoScan: boolean | undefined; queued: string[] } | undefined;
    harness.onWrite((state) => {
      const connections = ((state as { mediaConnections?: unknown[] }).mediaConnections ?? []).length;
      const refs = [...(state.mediaSecretCleanup ?? [])];
      if (connections === 1 && refs.includes(oldRef)) replacementWrite = { connections, autoScan: (state as { settings?: { libraryAutoScan?: boolean } }).settings?.libraryAutoScan, queued: refs };
    });
    await harness.manager.restoreSettingsConfiguration(harness.admin, exported, (state) => {
      ranMutator += 1;
      state.settings.libraryAutoScan = false;
    });
    assert.equal(ranMutator, 1, "the caller's settings mutator ran inside the one update");
    assert.equal(replacementWrite?.connections, 1, "the replacement landed in one write");
    assert.equal(replacementWrite?.autoScan, false, "together with the settings the same file carried");
    assert.equal(harness.store.settings().libraryAutoScan, false);
    const [restored] = harness.store.mediaConnections();
    assert.notEqual(restored!.id, connection.id, "a fresh local handle");
    assert.equal(restored!.enabled, false, "requiring a sign-in again");
    assert.equal(restored!.secretRef, undefined, "and never a credential");
    assert.deepEqual(harness.store.remoteLibraries()[0]!.allowedUsers, [], "grants never come out of a file");
    assert.equal(replacementWrite?.queued.includes(oldRef), true, "the replaced credential was queued durably for deletion");
    assert.equal(revokedContent.includes(connection.id), true, "what ran on the replaced connection was torn down");
    assert.equal(harness.store.users().find((user) => user.id === BOB)!.permissionsVersion, bumpedBefore + 1, "the account that lost its grant is told");
  });
});

test("a settings restore that is refused before its write changes nothing", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const exported = harness.manager.exportConfiguration(harness.admin);
    const snapshot = () => JSON.stringify({ connections: harness.store.mediaConnections(), libraries: harness.store.remoteLibraries() });
    const before = snapshot();
    const dangling = { version: 1, connections: [], libraries: [{ ...exported.libraries[0], connectionId: "mconn_" + "0".repeat(32) }] };
    await assert.rejects(harness.manager.restoreSettingsConfiguration(harness.admin, dangling, () => { throw new Error("must not run"); }), { code: "invalid-input" });
    assert.equal(snapshot(), before, "a configuration that does not stand on its own is refused before anything is written");
    harness.revokeBeforeNextWrite();
    await assert.rejects(harness.manager.restoreSettingsConfiguration(harness.admin, exported, () => undefined), ResourceError);
    assert.equal(snapshot(), before, "a revoked session writes nothing");
    assert.equal(harness.store.remoteLibraries()[0]!.id, library.id);
  });
});

test("startup and the periodic sweep expire orphaned history and mark a detached row once", async () => {
  const now = Date.parse("2026-06-01T00:00:00.000Z");
  const thirtyOneDaysAgo = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
  const connection = {
    id: `mconn_${"1".repeat(32)}`, provider: "jellyfin", name: "Media", baseUrl: "http://media.example",
    allowLan: false, allowLoopback: false, serverId: "server-1", accountId: "user-1", enabled: true, generation: 0,
    addedAt: "2026-01-01T00:00:00.000Z",
  };
  const library = {
    id: `rlib_${"2".repeat(32)}`, connectionId: connection.id, remoteId: "lib-1", name: "Library lib-1", type: "movie",
    enabled: true, order: 0, allowedUsers: [], showOnHome: true, showInContinueWatching: true,
  };
  const rows = {
    [historyRow("expired", "lib-1").key as string]: { ...historyRow("expired", "lib-1"), orphanedAt: thirtyOneDaysAgo },
    [historyRow("legacy", "lib-gone").key as string]: historyRow("legacy", "lib-gone"),
    [historyRow("live", "lib-1").key as string]: historyRow("live", "lib-1"),
  };
  const harness = await mount({ users: [admin], remoteMedia: { [ADA]: rows }, connections: [connection], libraries: [library], cleanupIntervalMs: 20 });
  try {
    assert.deepEqual(Object.keys(harness.store.userData(ADA).remoteMedia ?? {}).sort(),
      [historyRow("legacy", "lib-gone").key, historyRow("live", "lib-1").key].sort(),
      "the expired row is gone and the legacy one survives its first marking");
    assert.equal(typeof storedRow(harness, ADA, "legacy", "lib-gone")?.orphanedAt, "string", "a detached row starts its countdown now");
    assert.equal(storedRow(harness, ADA, "live", "lib-1")?.orphanedAt, undefined, "an attached row is never marked");
    const writes = harness.writes();
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(harness.writes(), writes, "a sweep with nothing to do never rewrites the state");
  } finally {
    await harness.close();
  }
});

test("settings restore atomically recovers matching history and marks removed attachments", async () => {
  await withHarness(async (harness) => {
    await seedMatchLibrary(harness, [movie("m1")]);
    const exported = harness.manager.exportConfiguration(harness.admin);
    const recent = new Date(Date.now() - 60_000).toISOString();
    const expired = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const rows = [
      { ...historyRow("retained", "lib-1"), orphanedAt: recent },
      historyRow("detached", "lib-2"),
      { ...historyRow("expired", "lib-1"), orphanedAt: expired },
    ];
    await seedHistory(harness, ADA, Object.fromEntries(rows.map((row) => [row.key as string, row])));
    let observed = false;
    harness.onWrite(() => {
      if (harness.store.mediaConnections()[0]?.enabled !== false) return;
      observed = true;
      assert.equal(storedRow(harness, ADA, "retained", "lib-1")?.orphanedAt, undefined);
      assert.equal(typeof storedRow(harness, ADA, "detached", "lib-2")?.orphanedAt, "string");
      assert.equal(storedRow(harness, ADA, "expired", "lib-1"), undefined);
    });
    await harness.manager.restoreSettingsConfiguration(harness.admin, exported, () => undefined);
    assert.equal(observed, true);
  });
});

const directoryLibrary = async (harness: Harness, remoteId: string, type: "movie" | "series" | "mixed" = "mixed", move: Record<string, unknown> = {}) => {
  const connection = harness.store.mediaConnections()[0] ?? await connect(harness);
  harness.server.libraries.push({ id: remoteId, name: `Library ${remoteId}`, type });
  return harness.manager.attachLibrary(harness.admin, connection.id, { remoteId, ...move });
};

test("browseDirectory reads one provider page for the root and never touches the snapshot index", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [folder("f1"), movie("m1", "Alien"), movie("m2", "Aliens")];
    let snapshotCalls = 0;
    (harness.index as unknown as { resolve: () => Promise<never> }).resolve = async () => {
      snapshotCalls += 1;
      throw new Error("the native browse must not use the snapshot index");
    };

    const page = await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(snapshotCalls, 0, "the native browse never asks for a snapshot");
    assert.deepEqual(page.items.map((item) => item.id), ["f1", "m1", "m2"]);
    assert.equal(page.items[0].type, "folder");
    assert.equal(page.items[0].poster, `/api/remote-libraries/${library.id}/items/f1/artwork/Primary?c=2`);
    assert.equal(page.total, 3);
    assert.equal(page.stale, false);
    assert.equal(page.cursor, undefined);
    assert.deepEqual(page.capabilities, { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false });
    assert.equal(harness.server.calls.includes("items"), false, "the recursive items operation is not used");
    assert.equal(harness.server.directoryCalls.at(-1)!.options.limit, 60, "the folder default page size");
    assert.equal(harness.server.directoryCalls.at(-1)!.options.mode, "folders", "a mixed library defaults to folders");
  });
});

test("manager capabilities gate content, browse defaults, browse writes and sorts", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "mixed" });

    await assert.rejects(
      harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1", browseMode: "folders" }),
      { code: "invalid-input", message: "The browse mode is not supported by this media server." },
    );
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    await assert.rejects(
      harness.manager.patchLibrary(harness.admin, library.id, { browseMode: "folders" }),
      { code: "invalid-input", message: "The browse mode is not supported by this media server." },
    );

    const before = harness.server.directoryCalls.length;
    await assert.rejects(
      harness.manager.browseDirectory(harness.admin, library.id, { sort: "size" }),
      { code: "invalid-input", message: "The sort is not supported by this media server." },
    );
    assert.equal(harness.server.directoryCalls.length, before, "an unsupported sort is refused before an upstream call");

    await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(harness.server.directoryCalls.at(-1)!.options.mode, "titles", "the capabilities' first mode is the default");
  }, {
    capabilities: () => ({ browseModes: ["titles"], sorts: ["name"], distinctLibraryIds: true, namespacedItemIds: false, ready: true, upstreamSignOut: true, freshGuardFacts: false }),
  });
});

test("manager readiness capabilities hide content while administrator setup remains available", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const library = await directoryLibrary(harness, "music");
    harness.server.detailOf["m1"] = movie("m1");
    harness.server.ancestorsOf["m1"] = ["music"];
    await assert.rejects(harness.manager.itemDetail(harness.admin, library.id, "m1"), { code: "not-found" });
    assert.equal((await harness.manager.listAdminLibraries(harness.admin)).length, 1);
    assert.equal(harness.store.mediaConnections()[0]!.id, connection.id);
  }, {
    capabilities: () => ({ browseModes: ["folders", "titles"], sorts: ["name", "added", "size"], distinctLibraryIds: true, namespacedItemIds: false, ready: false, upstreamSignOut: true, freshGuardFacts: false }),
  });
});

test("shufflePool keeps only playable titles under a proved folder", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.detailOf["folder-a"] = folder("folder-a", { parentId: "music" });
    harness.server.ancestorsOf["folder-a"] = ["music"];
    harness.server.items["folder-a"] = [
      movie("m1", "Film"),
      episode("e1", { seriesName: "Show", seriesId: "show", season: 1, episode: 2, parentId: "folder-a" }),
      { id: "music-video", name: "Video", type: "movie", musicVideo: true as const, providerIds: {} },
      folder("nested"),
      { id: "series", name: "Show", type: "series", providerIds: {} },
      { id: "season", name: "Season 1", type: "season", providerIds: {} },
    ];

    const pool = await harness.manager.shufflePool(harness.admin, library.id, "folder-a");

    assert.equal(pool.items.length, 3);
    assert.equal(pool.capped, false);
    assert.equal(pool.items[0]?.title, "Film");
    assert.equal(pool.items[1]?.title, "Show · S1E2 Episode e1");
    assert.equal(pool.items[2]?.title, "Video");
    assert.ok(pool.items.every((item) => item.itemId !== "nested" && item.itemId !== "series" && item.itemId !== "season"));
  });
});

test("shufflePool caps a large folder at 5000 playable titles", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.items["music"] = Array.from({ length: 5003 }, (_, index) => movie(`bulk-${index}`, `Bulk ${index}`));

    const pool = await harness.manager.shufflePool(harness.admin, library.id, undefined);

    assert.equal(pool.items.length, 5000);
    assert.equal(pool.capped, true);
    assert.equal(harness.server.calls.filter((call) => call === "items").length, 25, "the pool never exceeds its page budget");
  });
});

test("shufflePool reads the pages after the first side by side, at most four at a time", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    const all = Array.from({ length: 1874 }, (_, index) => movie(`bulk-${index}`, `Bulk ${index}`));
    let inFlight = 0;
    let most = 0;
    const offsets: number[] = [];
    harness.server.pageOverride = async (options) => {
      const offset = options.offset ?? 0;
      offsets.push(offset);
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { items: clone(all.slice(offset, offset + (options.limit ?? 100))), total: all.length };
    };

    const pool = await harness.manager.shufflePool(harness.admin, library.id, undefined);

    assert.equal(pool.items.length, 1874);
    assert.equal(new Set(pool.items.map((item) => item.itemId)).size, 1874);
    assert.deepEqual([...offsets].sort((a, b) => a - b), [0, 200, 400, 600, 800, 1000, 1200, 1400, 1600, 1800]);
    assert.equal(most, 4);
  });
});

test("a progressive shufflePool answers with the first page and hands the rest over behind it", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.items["music"] = Array.from({ length: 650 }, (_, index) => movie(`bulk-${index}`, `Bulk ${index}`));
    const more: string[] = [];
    let wanted = true;

    const pool = await harness.manager.shufflePool(harness.admin, library.id, undefined, undefined, {
      more: (items) => { more.push(...items.map((item) => item.itemId)); },
      wanted: () => wanted,
    });

    assert.equal(pool.items.length, 200, "the answer waits for one page only");
    assert.equal(pool.total, 650);
    await pool.rest;
    assert.equal(more.length, 450);
    assert.equal(new Set([...pool.items.map((item) => item.itemId), ...more]).size, 650);

    // A run that is gone stops the reading.
    more.length = 0;
    wanted = false;
    const stopped = await harness.manager.shufflePool(harness.admin, library.id, undefined, undefined, {
      more: (items) => { more.push(...items.map((item) => item.itemId)); },
      wanted: () => wanted,
    });
    await stopped.rest;
    assert.equal(more.length, 0);
  });
});

test("a remote shuffle cursor stops when the library grant or connection generation changes", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    const connection = harness.store.mediaConnections()[0]!;
    const bobAuthority: MediaServerAuthority = { actor: { id: BOB, secret: bob.secret }, assertCurrent: () => undefined };
    assert.equal(harness.manager.shuffleStillCurrent(bobAuthority, library.id, connection.generation), true);
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [] });
    assert.equal(harness.manager.shuffleStillCurrent(bobAuthority, library.id, connection.generation), false);
    const current = harness.store.mediaConnections()[0]!;
    assert.equal(harness.manager.shuffleStillCurrent(harness.admin, library.id, current.generation + 1), false);
  });
});

test("browseDirectory pages a nested folder and binds the cursor to every axis", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [folder("seasonA")];
    harness.server.detailOf["seasonA"] = folder("seasonA", { parentId: "music" });
    harness.server.ancestorsOf["seasonA"] = ["music"];
    harness.server.directories["seasonA"] = [movie("m1"), movie("m2"), movie("m3")];

    const first = await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "seasonA", limit: "2" });
    assert.deepEqual(first.items.map((item) => item.id), ["m1", "m2"]);
    assert.equal(first.total, 3);
    assert.ok(first.cursor);
    const second = await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "seasonA", limit: "2", cursor: first.cursor });
    assert.deepEqual(second.items.map((item) => item.id), ["m3"]);
    assert.equal(second.cursor, undefined);

    const providerCursorBefore = harness.server.directoryCalls.length;
    for (const mismatch of [{ parentId: "music" }, { sort: "added" }, { search: "x" }, { mode: "titles" }, { type: "movie" }]) {
      await assert.rejects(
        harness.manager.browseDirectory(harness.admin, library.id, { parentId: "seasonA", limit: "2", cursor: first.cursor, ...mismatch }),
        { code: "stale-generation" },
        JSON.stringify(mismatch),
      );
    }
    assert.equal(harness.server.directoryCalls.length, providerCursorBefore, "a mismatched cursor is refused before any provider call");

    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    await assert.rejects(harness.manager.browseDirectory(harness.bob, library.id, { parentId: "seasonA", limit: "2", cursor: first.cursor }), { code: "stale-generation" });

    await assert.rejects(harness.manager.browseDirectory(harness.admin, library.id, { mode: "grid" }), { code: "invalid-input" });
    await assert.rejects(harness.manager.browseDirectory(harness.admin, library.id, { sort: "date" }), { code: "invalid-input" });
    await assert.rejects(harness.manager.browseDirectory(harness.admin, library.id, { type: "folder" }), { code: "invalid-input" });
    await assert.rejects(harness.manager.browseDirectory(harness.admin, library.id, { unknown: "1" }), { code: "invalid-input" });
  });
});

test("browseDirectory refuses a nested parent that is not inside the granted library or is not browsable", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.detailOf["outside"] = folder("outside");
    harness.server.ancestorsOf["outside"] = ["other-library"];
    await assert.rejects(harness.manager.browseDirectory(harness.admin, library.id, { parentId: "outside" }), { code: "not-found" });

    harness.server.detailOf["movie-parent"] = movie("movie-parent");
    harness.server.ancestorsOf["movie-parent"] = ["music"];
    await assert.rejects(harness.manager.browseDirectory(harness.admin, library.id, { parentId: "movie-parent" }), { code: "invalid-input" });
  });
});

test("a kind without distinct library ids treats a same-id parent and item artwork as items", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "7");
    harness.server.libraries[0]!.primaryImageTag = "library-tag";
    harness.server.detailOf["7"] = folder("7", { hasPrimaryImage: true, primaryImageTag: "item-tag" });
    harness.server.ancestorsOf["7"] = ["7"];
    harness.server.directories["7"] = [movie("m1")];
    harness.server.artwork = { bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xdb]), contentType: "image/jpeg" };

    await imageBytes(await harness.manager.readArtwork(harness.admin, library.id, "7", "Primary"));
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1);
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1);
    assert.deepEqual(harness.server.artworkRequests.at(-1), {
      target: { kind: "item", id: "7" },
      imageType: "Primary",
      tag: "item-tag",
    });

    const page = await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "7" });
    assert.deepEqual(page.items.map((item) => item.id), ["m1"]);
    assert.deepEqual(harness.server.directoryCalls.at(-1)!.target, { kind: "item", id: "7" });
  }, {
    capabilities: () => ({ browseModes: ["folders", "titles"], sorts: ["name", "added", "size"], distinctLibraryIds: false, namespacedItemIds: false, ready: true, upstreamSignOut: true, freshGuardFacts: false }),
  });
});

test("Jellyfin keeps the library-root compatibility on the item artwork route", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "7", name: "Library 7", type: "mixed", primaryImageTag: "library-tag" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "7" });
    harness.server.artwork = { bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xdb]), contentType: "image/jpeg" };

    await imageBytes(await harness.manager.readArtwork(harness.admin, library.id, "7", "Primary"));
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 0);
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 0);
    assert.deepEqual(harness.server.artworkRequests.at(-1), {
      target: { kind: "library", id: "7" },
      imageType: "Primary",
      tag: "library-tag",
    });
  });
});

test("a grant revoked while a browse is waiting is refused before the page is returned", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [movie("m1")];
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });

    const held = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
    const entered = (() => { let signal!: () => void; const promise = new Promise<void>((resolve) => { signal = resolve; }); return { promise, signal }; })();
    harness.server.nudge = { op: "directory", wait: held.wait, entered: entered.signal };
    const browsing = harness.manager.browseDirectory(harness.bob, library.id, {});
    await entered.promise;
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [] });
    held.release();
    harness.server.nudge = undefined;
    await assert.rejects(browsing, { code: "not-found" });
  });
});

test("a folder is navigable and its artwork is served, but it is never playable", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [folder("f1")];
    harness.server.detailOf["f1"] = folder("f1");
    harness.server.ancestorsOf["f1"] = ["music"];
    harness.server.artwork = { bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xdb]), contentType: "image/jpeg" };

    const detail = await harness.manager.itemDetail(harness.admin, library.id, "f1");
    assert.equal(detail.item.type, "folder");
    const response = await harness.manager.readArtwork(harness.admin, library.id, "f1", "Primary");
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    await assert.rejects(harness.manager.itemVersions(harness.admin, library.id, "f1"), { code: "invalid-input" });
  });
});

test("previewDirectory prefers owned posters and bounds fallback to one child page", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "music", name: "Music", type: "mixed", primaryImageTag: "root-tag" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "music" });

    const root = await harness.manager.previewDirectory(harness.admin, library.id);
    assert.deepEqual(root.posters, [`/api/remote-libraries/${library.id}/artwork/Primary?c=2&tag=root-tag`], "a library root's own view image, tagged");
    assert.equal(harness.server.directoryCalls.length, 0, "the root's own poster needs no child page");

    harness.server.detailOf["f1"] = { ...folder("f1"), hasPrimaryImage: true, primaryImageTag: "folder-tag" };
    harness.server.ancestorsOf["f1"] = ["music"];
    const folderPreview = await harness.manager.previewDirectory(harness.admin, library.id, "f1");
    assert.deepEqual(folderPreview.posters, [`/api/remote-libraries/${library.id}/items/f1/artwork/Primary?c=2&tag=folder-tag`]);
    assert.equal(harness.server.directoryCalls.length, 0, "a folder's own poster needs no child page");

    harness.server.detailOf["f2"] = { ...folder("f2"), hasPrimaryImage: false };
    harness.server.ancestorsOf["f2"] = ["music"];
    harness.server.directories["f2"] = [{ ...folder("child"), hasPrimaryImage: true, primaryImageTag: "child-tag" }, folder("empty")];
    assert.deepEqual((await harness.manager.previewDirectory(harness.admin, library.id, "f2")).posters,
      [`/api/remote-libraries/${library.id}/items/child/artwork/Primary?c=2&tag=child-tag`]);
    assert.equal(harness.server.directoryCalls.length, 1, "one child page, without traversing nested folders");
    harness.server.artwork = { bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xdb]), contentType: "image/jpeg" };
    const imagesBefore = harness.server.calls.filter((call) => call === "detail").length;
    const image = await harness.manager.readArtwork(harness.admin, library.id, "child", "Primary");
    await image.arrayBuffer();
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, imagesBefore, "preview rows register image membership");

    harness.server.detailOf["s1"] = { id: "s1", name: "S1", type: "season", providerIds: {}, primaryImageTag: "season-tag" };
    harness.server.ancestorsOf["s1"] = ["music"];
    assert.deepEqual((await harness.manager.previewDirectory(harness.admin, library.id, "s1")).posters, [], "a season never shows a mosaic");

    const off = await directoryLibrary(harness, "music-2", "mixed", { mosaic: false });
    const before = harness.server.directoryCalls.length;
    assert.deepEqual(await harness.manager.previewDirectory(harness.admin, off.id), { posters: [], versions: [] });
    assert.equal(harness.server.directoryCalls.length, before, "a library with the mosaic off makes no provider call");
  });
});

test("previewDirectory draws an unidentified show from its episodes when no season has a picture", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "shows", name: "Shows", type: "mixed" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "shows" });
    harness.server.detailOf["sh1"] = { id: "sh1", name: "Unidentified show", type: "series", providerIds: {}, hasPrimaryImage: false };
    harness.server.ancestorsOf["sh1"] = ["shows"];
    harness.server.directoryOverride = (parentId, options) => {
      if (parentId !== "sh1") return { items: [], total: 0 };
      const items = options.type === "episode"
        ? [episode("e1", { seriesId: "sh1", hasPrimaryImage: true, primaryImageTag: "e1-tag" }), episode("e2", { seriesId: "sh1", hasPrimaryImage: true, primaryImageTag: "e2-tag" })]
        : [{ id: "season-1", name: "Season 1", type: "season" as const, providerIds: {}, hasPrimaryImage: false }];
      return { items, total: items.length };
    };

    const preview = await harness.manager.previewDirectory(harness.admin, library.id, "sh1");
    assert.deepEqual(preview.posters, [
      `/api/remote-libraries/${library.id}/items/e1/artwork/Primary?c=2&tag=e1-tag`,
      `/api/remote-libraries/${library.id}/items/e2/artwork/Primary?c=2&tag=e2-tag`,
    ]);
    assert.deepEqual(harness.server.directoryCalls.map((call) => call.options.type ?? null), [null, "episode"],
      "the season page first, then one bounded episode page");
  });
});

test("root child mosaics read one bounded page and never walk folders", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "music", name: "Music", type: "mixed", primaryImageTag: "root-tag" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "music" });
    harness.server.directories["music"] = Array.from({ length: 15 }, (_, i) => ({ ...folder(`child-${i}`), hasPrimaryImage: true, primaryImageTag: `tag-${i}` }));
    const preview = await harness.manager.previewDirectory(harness.admin, library.id, undefined, undefined, true);
    assert.equal(preview.posters.length, 4);
    assert.equal(harness.server.directoryCalls.length, 1);
    assert.equal(harness.server.directoryCalls[0]!.options.limit, 12);
    assert.ok(preview.posters.every((url) => url.includes("/items/child-")));
    const off = await directoryLibrary(harness, "music-off", "mixed", { mosaic: false });
    const calls = harness.server.calls.length;
    assert.deepEqual(await harness.manager.previewDirectory(harness.admin, off.id, undefined, undefined, true), { posters: [], versions: [] });
    assert.equal(harness.server.calls.length, calls);
  });
});

test("a film root mosaic reads one native title page instead of posterless physical folders", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "movies", "movie");
    harness.server.directories["movies"] = [{ ...movie("film"), hasPrimaryImage: true, primaryImageTag: "poster" }];
    const preview = await harness.manager.previewDirectory(harness.admin, library.id, undefined, undefined, true);
    assert.equal(preview.posters.length, 1);
    assert.equal(harness.server.directoryCalls.length, 1);
    assert.deepEqual(harness.server.directoryCalls[0]!.options, { mode: "titles", type: "movie", limit: 12 });
  });
});

test("a folder's mosaic is listed once and served from that listing afterwards", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "movies", "movie");
    harness.server.directories["movies"] = [{ ...movie("film"), hasPrimaryImage: true, primaryImageTag: "poster" }];
    const first = await harness.manager.previewDirectory(harness.admin, library.id, undefined, undefined, true);
    assert.equal(first.posters.length, 1);
    assert.equal(harness.server.directoryCalls.length, 1);

    const second = await harness.manager.previewDirectory(harness.admin, library.id, undefined, undefined, true);
    assert.deepEqual(second.posters, first.posters, "the same posters are handed out again");
    assert.equal(harness.server.directoryCalls.length, 1, "the mosaic is not listed a second time");

    // The rows come back with the listing, so the pictures the tile draws need no walk of their own.
    harness.server.artwork = { bytes: Uint8Array.from([0xff, 0xd8, 0xff, 0xdb]), contentType: "image/jpeg" };
    const detailsBefore = harness.server.calls.filter((call) => call === "detail").length;
    const image = await harness.manager.readArtwork(harness.admin, library.id, "film", "Primary");
    await image.arrayBuffer();
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, detailsBefore, "a re-served listing proves its items again");
  });
});

test("a title the listing just proved opens without walking its ancestors again", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "movies", "movie");
    harness.server.directories["movies"] = [{ ...movie("m1"), hasPrimaryImage: true, primaryImageTag: "poster" }];
    harness.server.detailOf["m1"] = { ...movie("m1"), hasPrimaryImage: true, primaryImageTag: "poster" };
    harness.server.ancestorsOf["m1"] = ["movies"];
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    const walked = harness.server.calls.filter((call) => call === "ancestors").length;

    const detail = await harness.manager.itemDetail(harness.admin, library.id, "m1");
    assert.equal(detail.item.id, "m1");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, walked, "the listing's proof stands in for the ancestor walk");

    await harness.manager.itemVersions(harness.admin, library.id, "m1");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, walked, "and for the sources read behind the same title");

    // A title no listing mentioned is proved the way it always was.
    harness.server.detailOf["m2"] = movie("m2");
    harness.server.ancestorsOf["m2"] = ["movies"];
    await harness.manager.itemDetail(harness.admin, library.id, "m2");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, walked + 1, "an unproved title still walks");
  });
});

test("previewDirectory refuses an aborted or revoked request", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    await assert.rejects(harness.manager.previewDirectory(harness.admin, library.id, "f1", AbortSignal.abort()), { code: "cancelled" });

    harness.server.detailOf["f1"] = { ...folder("f1"), hasPrimaryImage: true, primaryImageTag: "tag" };
    harness.server.ancestorsOf["f1"] = ["music"];
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    const held = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
    const entered = (() => { let signal!: () => void; const promise = new Promise<void>((resolve) => { signal = resolve; }); return { promise, signal }; })();
    harness.server.nudge = { op: "detail", wait: held.wait, entered: entered.signal };
    const previewing = harness.manager.previewDirectory(harness.bob, library.id, "f1");
    await entered.promise;
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [] });
    held.release();
    harness.server.nudge = undefined;
    await assert.rejects(previewing, { code: "not-found" });
  });
});

test("a display-only settings change keeps the generation, the runtime and any live cursor", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "music", name: "Music", type: "mixed" });
    harness.server.directories["music"] = [movie("m1"), movie("m2")];
    harness.server.versionsOf["m1"] = [{ id: "v1" }];
    harness.server.ancestorsOf["m1"] = ["music"];
    harness.server.detailOf["m1"] = movie("m1");
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "music" });

    const first = await harness.manager.browseDirectory(harness.admin, library.id, { limit: "1" });
    assert.ok(first.cursor);
    await harness.manager.itemVersions(harness.admin, library.id, "m1");
    const generation = harness.store.mediaConnections()[0]!.generation;
    const closedBefore = harness.server.closed;

    const patched = await harness.manager.patchLibrary(harness.admin, library.id, { mosaic: false, showInFavorites: false });
    assert.equal(patched.mosaic, false);
    assert.equal(patched.showInFavorites, false);
    assert.equal(harness.store.mediaConnections()[0]!.generation, generation, "a display-only change never bumps the generation");
    assert.equal(harness.server.closed, closedBefore, "no live transport was closed");

    const continued = await harness.manager.browseDirectory(harness.admin, library.id, { limit: "1", cursor: first.cursor });
    assert.deepEqual(continued.items.map((item) => item.id), ["m2"], "the pre-change cursor still pages");
    const versions = await harness.manager.itemVersions(harness.admin, library.id, "m1");
    assert.equal(versions.versions[0]!.id, "v1", "the live reference still revalidates");

    // A later mode switch is display-only too: it never bumps the generation or drops the runtime.
    const remoded = await harness.manager.patchLibrary(harness.admin, library.id, { browseMode: "titles" });
    assert.equal(remoded.browseMode, "titles");
    assert.equal(harness.store.mediaConnections()[0]!.generation, generation, "a mode change never bumps the generation");
    assert.equal(harness.server.closed, closedBefore, "still no transport was closed");
  });
});


test("a generation change drops the cached session facts so the next read re-proves them", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedMatchLibrary(harness, [movie("m1", "Alien")]);
    harness.server.directories["lib-1"] = [movie("m1", "Alien")];
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(harness.server.calls.filter((call) => call === "info").length, 1, "the facts are proved once");
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(harness.server.calls.filter((call) => call === "info").length, 1, "and reused inside the window");

    // Disabling and re-enabling the connection bumps the generation and drops its runtime.
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: true });
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(harness.server.calls.filter((call) => call === "info").length, 2, "a new generation re-proves the facts");
  });
});


test("a saturated global lane cannot release a catch-up burst to one server", async (t) => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    const lane = harness.manager as unknown as {
      runtimes: Map<string, unknown>;
      net: (runtime: unknown, signal: AbortSignal, work: () => Promise<void>) => Promise<void>;
    };
    const runtime = lane.runtimes.get(connection.id);
    assert.ok(runtime);
    const held = deferred();
    const signal = new AbortController().signal;
    const starts: number[] = [];
    await onPacingClock(t, harness, connection.id, async () => {
      const blockers = Array.from({ length: 4 }, () => lane.net(runtime, signal, () => held.promise));
      const queued = Array.from({ length: 6 }, () => lane.net(runtime, signal, async () => { starts.push(Date.now()); }));
      while (netQueueLength(harness) < 6) await tick();
      held.resolve();
      await Promise.all([...blockers, ...queued]);
    });
    assert.deepEqual(startGaps(starts), [25, 25, 25, 25, 25], "dispatches remain spaced after saturation");
  }, { networkStartIntervalMs: 25 });
});

test("a page's own ids are proved once, so listing them then reading their images needs no detail or ancestor call", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [
      { ...artMovie("a1"), primaryImageTag: "t1" },
      { ...artMovie("a2"), primaryImageTag: "t2" },
    ];
    harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    const page = await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.equal(page.items.length, 2);
    const before = harness.server.calls.length;
    const responses = await Promise.all(page.items.map((item) => harness.manager.readArtwork(harness.admin, library.id, item.id, "Primary")));
    assert.ok(responses.every((response) => response.status === 200));
    const after = harness.server.calls.slice(before);
    assert.equal(after.filter((call) => call === "detail").length, 0, "no per-image detail");
    assert.equal(after.filter((call) => call === "ancestors").length, 0, "no per-image ancestor chain");
    assert.equal(after.filter((call) => call === "artwork").length, 2, "each image was fetched once");

    const detailBefore = harness.server.calls.length;
    const details = await Promise.all(page.items.map((item) => harness.manager.readArtwork(harness.admin, library.id, item.id, "Primary", undefined, { size: "detail" })));
    assert.ok(details.every((response) => response.status === 200));
    const detailAfter = harness.server.calls.slice(detailBefore);
    assert.equal(detailAfter.filter((call) => call === "detail").length, 0, "no per-image detail for a detail variant");
    assert.equal(detailAfter.filter((call) => call === "ancestors").length, 0, "no per-image ancestor chain for a detail variant");
    assert.equal(detailAfter.filter((call) => call === "artwork").length, 2, "each detail image was fetched once");
  });
});

/** A library whose page carries a poster tag, browsed once so the membership proof exists. */
const taggedLibrary = async (harness: Harness, tag = "t1") => {
  const library = await directoryLibrary(harness, "music");
  harness.server.directories["music"] = [{ ...artMovie("a1"), primaryImageTag: tag }];
  harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
  await harness.manager.browseDirectory(harness.admin, library.id, {});
  return library;
};

/** How many readers are waiting on the remote image cache's in-flight artwork body. */
const cacheWaiters = (harness: Harness): number => {
  const cache = (harness.manager as unknown as { remoteImages: { inflight: Map<string, { waiters: Set<unknown> }> } }).remoteImages;
  let total = 0;
  for (const entry of cache.inflight.values()) total += entry.waiters.size;
  return total;
};

test("a remote poster read twice is served from the cache without a second upstream call", async () => {
  await withHarness(async (harness) => {
    const library = await taggedLibrary(harness);
    const first = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    assert.equal(first.headers.get("cache-control"), "private, no-cache");
    assert.deepEqual(await imageBytes(first), [1, 2, 3]);
    assert.deepEqual(harness.server.artworkRequests, [{ target: { kind: "item", id: "a1" }, imageType: "Primary", tag: "t1" }], "the proof tag travels upstream");

    const second = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    assert.deepEqual(await imageBytes(second), [1, 2, 3]);
    assert.equal(harness.server.artworkRequests.length, 1, "the second read never reached the provider");
  }, { cacheRemoteImages: true });
});

test("a URL whose tag equals the proof tag is a cache hit and is revalidated", async () => {
  await withHarness(async (harness) => {
    const library = await taggedLibrary(harness);
    const plain = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    await imageBytes(plain);

    const tagged = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { tag: "t1" });
    assert.equal(tagged.headers.get("cache-control"), "private, no-cache");
    assert.deepEqual(await imageBytes(tagged), [1, 2, 3]);
    assert.equal(harness.server.artworkRequests.length, 1, "the same proof tag is the same cache entry");
  }, { cacheRemoteImages: true });
});

test("a client tag that differs from the proof tag is cached under its own tag", async () => {
  await withHarness(async (harness) => {
    const library = await taggedLibrary(harness);
    for (let index = 0; index < 2; index += 1) {
      const response = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { tag: "other" });
      assert.deepEqual(await imageBytes(response), [1, 2, 3]);
      assert.equal(response.headers.get("cache-control"), "private, no-cache", "an outdated address is revalidated");
    }
    assert.deepEqual(harness.server.artworkRequests, [
      { target: { kind: "item", id: "a1" }, imageType: "Primary", tag: "t1" },
    ], "an outdated address is fetched once and then served from its own entry");

    const conditional = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { tag: "other", ifNoneMatch: `"other"` });
    assert.equal(conditional.status, 304, "its own validator answers a repeat of that address");

    const plain = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    await imageBytes(plain);
    assert.deepEqual(harness.server.artworkRequests.at(-1), { target: { kind: "item", id: "a1" }, imageType: "Primary", tag: "t1" }, "the untagged read is still its own entry");
  }, { cacheRemoteImages: true });
});

test("a role with no proof tag is never stored, so every read reaches the provider", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [artMovie("a1")];
    harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    await imageBytes(await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary"));
    await imageBytes(await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary"));
    assert.equal(harness.server.artworkRequests.length, 2, "a proof tag is what makes a poster storeable");
  }, { cacheRemoteImages: true });
});

test("a cached remote poster still refuses a disabled library and one the account may not see", async () => {
  await withHarness(async (harness) => {
    const library = await taggedLibrary(harness);
    await imageBytes(await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary"));
    const fetched = harness.server.artworkRequests.length;

    await harness.manager.patchLibrary(harness.admin, library.id, { enabled: false });
    await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary"), { code: "not-found" });
    assert.equal(harness.server.artworkRequests.length, fetched, "a disabled library is never served from the cache");

    await harness.manager.patchLibrary(harness.admin, library.id, { enabled: true, allowedUsers: [BOB] });
    await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary"), { code: "not-found" });
    assert.equal(harness.server.artworkRequests.length, fetched, "an account without the grant is refused before the cache");
  }, { cacheRemoteImages: true });
});

test("two overlapping reads of one poster share a single upstream call", async () => {
  await withHarness(async (harness) => {
    const library = await taggedLibrary(harness);
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "artwork", wait: held.promise, entered: () => entered.resolve() };
    const first = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    const second = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    await entered.promise;
    await until(() => harness.server.artworkRequests.length === 1);
    await new Promise((resolve) => setImmediate(resolve));
    held.resolve();
    harness.server.nudge = undefined;
    const responses = await Promise.all([first, second]);
    for (const response of responses) assert.deepEqual(await imageBytes(response), [1, 2, 3]);
    assert.equal(harness.server.artworkRequests.length, 1);
    assert.equal(harness.server.artworkCancelled, 0, "no waiter left, so the upstream was never cancelled");
  }, { cacheRemoteImages: true });
});

test("the only waiter leaving aborts the shared upstream and the next read fetches afresh", async () => {
  await withHarness(async (harness) => {
    const library = await taggedLibrary(harness);
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "artwork", wait: held.promise, entered: () => entered.resolve() };
    const controller = new AbortController();
    const pending = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", controller.signal);
    await entered.promise;
    controller.abort();
    await assert.rejects(pending);
    held.resolve();
    harness.server.nudge = undefined;
    await until(() => harness.server.artworkCancelled === 1);

    const again = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    assert.deepEqual(await imageBytes(again), [1, 2, 3]);
    assert.equal(harness.server.artworkRequests.length, 2, "nothing was stored, so the poster is fetched again");
  }, { cacheRemoteImages: true });
});

test("the first of two waiters leaving leaves the second and the stored bytes alone", async () => {
  await withHarness(async (harness) => {
    const library = await taggedLibrary(harness);
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "artwork", wait: held.promise, entered: () => entered.resolve() };
    const first = new AbortController();
    const leaving = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", first.signal);
    const staying = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    await entered.promise;
    await until(() => cacheWaiters(harness) === 2);
    first.abort();
    assert.equal(cacheWaiters(harness), 1, "only the aborting waiter left");
    await assert.rejects(leaving);
    held.resolve();
    harness.server.nudge = undefined;

    assert.deepEqual(await imageBytes(await staying), [1, 2, 3], "the remaining waiter still gets the bytes");
    assert.equal(harness.server.artworkCancelled, 0);
    const third = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    await imageBytes(third);
    assert.equal(harness.server.artworkRequests.length, 1, "the body was stored");
  }, { cacheRemoteImages: true });
});

test("a failed or non-200 upstream stores nothing", async () => {
  await withHarness(async (harness) => {
    const library = await taggedLibrary(harness);
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png", status: 500 };
    await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary"));
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png", error: new MediaServerError("unavailable", "down") };
    await assert.rejects(harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary"));

    harness.server.artwork = { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    const response = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    assert.deepEqual(await imageBytes(response), [1, 2, 3]);
    assert.equal(harness.server.artworkRequests.length, 3, "neither failure was stored");
  }, { cacheRemoteImages: true });
});

test("an image response is cancelled when its grant disappears while headers are pending", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [artMovie("a1")];
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    const held = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "artwork", wait: held.promise, entered: entered.resolve };
    const pending = harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    await entered.promise;
    await harness.manager.patchLibrary(harness.admin, library.id, { enabled: false });
    held.resolve();
    await assert.rejects(pending, { code: "not-found" });
    assert.equal(harness.server.artworkCancelled, 1);
  });
});

test("a matching If-None-Match is a local 304 with zero upstream work and a revoked grant is a 404", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [{ ...artMovie("a1"), primaryImageTag: "tag1" }];
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    const before = harness.server.calls.length;
    const response = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { ifNoneMatch: `"tag1"` });
    assert.equal(response.status, 304);
    assert.equal(response.headers.get("etag"), `"tag1"`);
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
    assert.equal(harness.server.calls.length, before, "a 304 makes no upstream call");
    assert.equal(harness.server.artworkRequests.length, 0, "and no image bytes are fetched");

    await harness.manager.patchLibrary(harness.admin, library.id, { enabled: false });
    await assert.rejects(
      harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { ifNoneMatch: `"tag1"` }),
      { code: "not-found" },
      "a revoked grant reads as missing even for a conditional request",
    );
  });
});

test("revalidating a tagged picture after the proof window spends no upstream proof", async () => {
  let now = 1_000_000;
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [{ ...artMovie("a1"), primaryImageTag: "tag1" }];
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    now += 6 * 60_000;
    const before = harness.server.calls.length;
    const response = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { tag: "tag1", ifNoneMatch: `"tag1"` });
    assert.equal(response.status, 304);
    const after = harness.server.calls.slice(before);
    assert.deepEqual(after.filter((operation) => /item|detail/i.test(operation)), [], "no item proof was fetched upstream");
    assert.equal(harness.server.artworkRequests.length, 0);

    await harness.manager.patchLibrary(harness.admin, library.id, { enabled: false });
    await assert.rejects(
      harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { tag: "tag1", ifNoneMatch: `"tag1"` }),
      { code: "not-found" },
      "a revoked grant still refuses the revalidation",
    );
  }, { clock: () => now });
});

test("a detail artwork variant carries its own ETag that a tile conditional can never satisfy", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [{ ...artMovie("a1"), primaryImageTag: "tag1" }];
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});

    const tile = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary");
    assert.equal(tile.headers.get("etag"), `"tag1"`);
    await imageBytes(tile);
    const detail = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { size: "detail" });
    assert.equal(detail.headers.get("etag"), `"tag1:detail"`, "the detail variant is tagged apart from the tile");
    await imageBytes(detail);
    assert.notEqual(tile.headers.get("etag"), detail.headers.get("etag"));

    const imagesBefore = harness.server.artworkRequests.length;
    const mismatch = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { size: "detail", ifNoneMatch: `"tag1"` });
    assert.equal(mismatch.status, 200, "a tile ETag is never a false 304 for a detail request");
    assert.equal(harness.server.artworkRequests.length, imagesBefore + 1, "the detail fetch did run");
    await imageBytes(mismatch);

    const tileMismatch = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { ifNoneMatch: `"tag1:detail"` });
    assert.equal(tileMismatch.status, 200, "a detail ETag is never a false 304 for a tile request");
    await imageBytes(tileMismatch);

    const callsBefore304 = harness.server.calls.length;
    const imagesBefore304 = harness.server.artworkRequests.length;
    const notModified = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { size: "detail", ifNoneMatch: `"tag1:detail"` });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get("etag"), `"tag1:detail"`);
    assert.equal(harness.server.calls.length, callsBefore304, "a detail 304 makes no upstream call");
    assert.equal(harness.server.artworkRequests.length, imagesBefore304, "a detail 304 fetches no image bytes");
  });
});

test("a backdrop tile and its detail variant carry their own ETags", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [{ ...artMovie("a1"), hasBackdropImage: true, backdropImageTag: "b1" }];
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});

    const tile = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Backdrop", undefined, { size: "tile" });
    assert.equal(tile.headers.get("etag"), `"b1:tile"`, "the tile variant is tagged apart from the wide backdrop");
    await imageBytes(tile);
    const detail = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Backdrop", undefined, { size: "detail" });
    assert.equal(detail.headers.get("etag"), `"b1:detail"`);
    await imageBytes(detail);
    assert.notEqual(tile.headers.get("etag"), detail.headers.get("etag"));

    const imagesBefore = harness.server.artworkRequests.length;
    const mismatch = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Backdrop", undefined, { size: "tile", ifNoneMatch: `"b1:detail"` });
    assert.equal(mismatch.status, 200, "a detail ETag is never a false 304 for a tile request");
    assert.equal(harness.server.artworkRequests.length, imagesBefore + 1, "the tile fetch did run");
    await imageBytes(mismatch);

    const notModified = await harness.manager.readArtwork(harness.admin, library.id, "a1", "Backdrop", undefined, { size: "tile", ifNoneMatch: `"b1:tile"` });
    assert.equal(notModified.status, 304, "the tile's own ETag answers a tile conditional");
    assert.equal(notModified.headers.get("etag"), `"b1:tile"`);
  });
});

test("a revoked grant refuses a detail artwork read exactly like a tile", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [{ ...artMovie("a1"), primaryImageTag: "tag1" }];
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    await harness.manager.patchLibrary(harness.admin, library.id, { enabled: false });
    await assert.rejects(
      harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { size: "detail" }),
      { code: "not-found" },
      "a revoked grant refuses a plain detail read",
    );
    await assert.rejects(
      harness.manager.readArtwork(harness.admin, library.id, "a1", "Primary", undefined, { size: "detail", ifNoneMatch: `"tag1:detail"` }),
      { code: "not-found" },
      "a revoked grant refuses a matching detail conditional before any local 304",
    );
    assert.equal(harness.server.artworkRequests.length, 0, "a revoked grant fetches no image bytes");
  });
});

test("a membership proof never crosses actors or connections' generations", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [artMovie("a1")];
    harness.server.detailOf["a1"] = artMovie("a1");
    harness.server.ancestorsOf["a1"] = ["music"];
    harness.server.artwork = { bytes: new Uint8Array([1]), contentType: "image/png" };
    await harness.manager.browseDirectory(harness.admin, library.id, {});
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    const before = harness.server.calls.length;
    const response = await harness.manager.readArtwork(harness.bob, library.id, "a1", "Primary");
    assert.equal(response.status, 200);
    assert.ok(harness.server.calls.slice(before).includes("detail"), "a second actor holds no proof of its own, so it proves membership afresh");
  });
});

test("a first nested page proves its parent once and a signed continuation proves nothing further", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [folder("seasonA")];
    harness.server.directories["seasonA"] = [movie("m1"), movie("m2"), movie("m3")];
    harness.server.detailOf["seasonA"] = folder("seasonA", { parentId: "music" });
    harness.server.ancestorsOf["seasonA"] = ["music"];
    const first = await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "seasonA", limit: "2" });
    assert.deepEqual(first.items.map((item) => item.id), ["m1", "m2"]);
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1, "the parent is proved once");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1);
    const second = await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "seasonA", limit: "2", cursor: first.cursor });
    assert.deepEqual(second.items.map((item) => item.id), ["m3"]);
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1, "a signed continuation proves no parent again");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1, "and reads no ancestor chain again");
  });
});

test("a tampered or foreign-parent cursor is refused before any provider call", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.directories["music"] = [folder("seasonA")];
    harness.server.directories["seasonA"] = [movie("m1"), movie("m2")];
    harness.server.detailOf["seasonA"] = folder("seasonA", { parentId: "music" });
    harness.server.ancestorsOf["seasonA"] = ["music"];
    const first = await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "seasonA", limit: "1" });
    assert.ok(first.cursor);

    // A cursor with its payload rewritten no longer carries this process's signature.
    const raw = Buffer.from(first.cursor, "base64url").toString("utf8");
    const forged = Buffer.from(raw.replace("seasonA", "seasonB"), "utf8").toString("base64url");
    const directoryCalls = harness.server.directoryCalls.length;
    await assert.rejects(
      harness.manager.browseDirectory(harness.admin, library.id, { parentId: "seasonA", limit: "1", cursor: forged }),
      { code: "invalid-input" },
    );
    // A cursor bound to one parent is refused for another before the provider is reached.
    await assert.rejects(
      harness.manager.browseDirectory(harness.admin, library.id, { parentId: "seasonB", limit: "1", cursor: first.cursor }),
      { code: "stale-generation" },
    );
    assert.equal(harness.server.directoryCalls.length, directoryCalls, "neither cursor reached the provider");
  });
});

test("a browse cursor bound to the library kind is refused for an item with the same id", async () => {
  let distinctLibraryIds = true;
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "7");
    harness.server.directories["7"] = [movie("m1"), movie("m2")];
    const first = await harness.manager.browseDirectory(harness.admin, library.id, { limit: "1" });
    assert.ok(first.cursor);
    distinctLibraryIds = false;
    const before = harness.server.directoryCalls.length;
    await assert.rejects(
      harness.manager.browseDirectory(harness.admin, library.id, { parentId: "7", limit: "1", cursor: first.cursor }),
      { code: "stale-generation" },
    );
    assert.equal(harness.server.directoryCalls.length, before, "the other target kind is refused before a provider call");
  }, {
    capabilities: () => ({
      browseModes: ["folders", "titles"],
      sorts: ["name", "added", "size"],
      distinctLibraryIds,
      namespacedItemIds: false,
      ready: true,
      upstreamSignOut: true,
      freshGuardFacts: false,
    }),
  });
});

test("matching a large catalogue is one query with no scan, and an episode match is one bounded season page", async () => {
  await withHarness(async (harness) => {
    const catalogue: ProviderItem[] = Array.from({ length: 500 }, (_value, index) => ({
      id: `m${index}`, name: `Movie ${index}`, type: "movie", providerIds: { imdb: `tt${1000 + index}` },
    }));
    catalogue.push({ id: "alien", name: "Alien", type: "movie", providerIds: { imdb: "tt1" } });
    catalogue.push({ id: "show", name: "Show", type: "series", providerIds: { imdb: "tt5" } });
    for (let index = 1; index <= 200; index += 1) catalogue.push(episode(`e${index}`, { seriesId: "show", season: 1, episode: index }));
    const { library } = await seedMatchLibrary(harness, catalogue);

    const movieBefore = harness.server.calls.length;
    const matches = await harness.manager.matchingItems(harness.admin, library.id, "movie", "tt1");
    assert.deepEqual(matches.map((item) => item.id), ["alien"]);
    const movieCalls = harness.server.calls.slice(movieBefore);
    assert.equal(movieCalls.filter((call) => call === "find").length, 1, "one provider-id query");
    assert.equal(movieCalls.filter((call) => call === "items").length, 0, "no full scan");
    assert.equal(movieCalls.filter((call) => call === "directory").length, 0, "and no browse page for a movie");

    harness.server.versionsOf["e2"] = [{ id: "v1" }];
    const episodeBefore = harness.server.calls.length;
    const episodes = await harness.manager.matchedVersions(harness.admin, library.id, "series", "tt5:1:2", undefined, "Show");
    assert.deepEqual(episodes.map((entry) => entry.item.id), ["e2"]);
    const episodeCalls = harness.server.calls.slice(episodeBefore);
    assert.equal(episodeCalls.filter((call) => call === "find").length, 1, "one series candidate query");
    assert.equal(episodeCalls.filter((call) => call === "items").length, 0, "no scan for an episode");
    const seasonPages = harness.server.directoryCalls.filter((call) => call.parentId === "show");
    assert.equal(seasonPages.length, 1, "one parent-scoped season episode page");
    assert.equal(seasonPages[0]!.options.season, 1, "scoped to the requested season");
    assert.equal(seasonPages[0]!.options.limit, 200, "bounded to one page");
    assert.equal(harness.server.matchCalls.at(-1)?.nameHint, "Show", "the resolved series title is passed through");
  });
});


test("visible library roots use cached own posters without any upstream request", async () => {
  let now = 1_000;
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "music", name: "Music", type: "mixed", primaryImageTag: "root-tag" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "music" });
    const before = harness.server.calls.length;
    const roots = await harness.manager.visibleLibraries(harness.admin);
    assert.equal(roots[0]?.poster, `/api/remote-libraries/${library.id}/artwork/Primary?c=2&tag=root-tag`);
    assert.equal(harness.server.calls.length, before);
    now += 30_001;
    assert.equal((await harness.manager.visibleLibraries(harness.admin))[0]?.poster, undefined);
    assert.equal(harness.server.calls.length, before, "an expired view never makes the local list fetch upstream");
  }, { clock: () => now });
});

test("signed continuations renew parent membership after five minutes", async () => {
  let now = 1_000;
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "music");
    harness.server.detailOf["parent"] = folder("parent");
    harness.server.ancestorsOf["parent"] = ["music"];
    harness.server.directories["parent"] = [movie("m1"), movie("m2"), movie("m3")];
    const first = await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "parent", limit: "1" });
    now += 240_000;
    const second = await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "parent", limit: "1", cursor: first.cursor });
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1);
    now += 60_001;
    harness.server.ancestorsOf["parent"] = ["another-library"];
    const before = harness.server.directoryCalls.length;
    await assert.rejects(harness.manager.browseDirectory(harness.admin, library.id, { parentId: "parent", limit: "1", cursor: second.cursor }), { code: "not-found" });
    assert.equal(harness.server.directoryCalls.length, before, "expired membership is re-proved before continuing");
  }, { clock: () => now });
});

test("the copy destination is set, kept and reset without disturbing anything else", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const films = localLibrary("lib_a1b2c3d4", "movie");
    const shows = localLibrary("lib_b2c3d4e5", "series");
    await harness.store.update((state) => { state.libraries = [films, shows]; });
    const generation = harness.store.mediaConnections()[0]!.generation;

    const stored = await harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: films.id });
    assert.equal(stored.downloadLibraryId, films.id);
    assert.equal(harness.store.remoteLibraries()[0]!.downloadLibraryId, films.id);
    assert.equal(harness.store.mediaConnections()[0]!.generation, generation, "a copy destination never bumps the generation");

    // A patch that says nothing about it keeps it, and so does a reload from the disk.
    const renamed = await harness.manager.patchLibrary(harness.admin, library.id, { name: "Films" });
    assert.equal(renamed.downloadLibraryId, films.id, "an unrelated patch keeps the setting");
    const reopened = new Store(harness.dir, harness.dir);
    await reopened.load();
    assert.equal(reopened.remoteLibraries()[0]!.downloadLibraryId, films.id, "the setting survives a reload");

    const cleared = await harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: null });
    assert.equal("downloadLibraryId" in cleared, false, "null removes the override");
    assert.equal("downloadLibraryId" in harness.store.remoteLibraries()[0]!, false, "and stores no empty field");
    assert.equal(harness.store.mediaConnections()[0]!.generation, generation, "clearing it bumps nothing either");
  });
});

test("a malformed or unusable copy destination is refused and nothing is written", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "music", name: "Music", type: "mixed" });
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const mixed = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "music" });
    const films = localLibrary("lib_a1b2c3d4", "movie");
    const shows = localLibrary("lib_b2c3d4e5", "series");
    const box = localLibrary("lib_c3d4e5f6", "mixed");
    const off = localLibrary("lib_d4e5f6a7", "movie", { enabled: false });
    const readOnly = localLibrary("lib_e5f6a7b8", "movie", { readOnly: true });
    const away = localLibrary("lib_f6a7b8c9", "movie", { unreachable: true });
    await harness.store.update((state) => { state.libraries = [films, shows, box, off, readOnly, away]; });

    for (const value of [`rlib_${"a".repeat(32)}`, "lib_zzzzzzzz", "", "not-a-handle", 42, {}, true]) {
      await assert.rejects(
        harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: value as never }),
        { code: "invalid-input" },
        `the handle ${JSON.stringify(value)} is refused`,
      );
    }
    await assert.rejects(harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: "lib_00000000" }), { code: "invalid-input" },
      "a well-formed handle that names no library is refused");
    // A movie remote library takes a movie or mixed destination, never a series one.
    await assert.rejects(harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: shows.id }), { code: "invalid-input" });
    for (const entry of [off, readOnly, away]) {
      await assert.rejects(harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: entry.id }), { code: "invalid-input" },
        `a ${entry.id} destination that cannot be written to is refused`);
    }
    // A mixed remote library only ever lands in a mixed local library.
    await assert.rejects(harness.manager.patchLibrary(harness.admin, mixed.id, { downloadLibraryId: films.id }), { code: "invalid-input" });
    const accepted = await harness.manager.patchLibrary(harness.admin, mixed.id, { downloadLibraryId: box.id });
    assert.equal(accepted.downloadLibraryId, box.id);

    assert.equal(harness.store.remoteLibraries().length, 2, "a refused patch writes nothing");
    assert.equal("downloadLibraryId" in harness.store.remoteLibraries().find((entry) => entry.id === library.id)!, false);
  });
});

test("the stored storage rules are set, kept and reset without disturbing anything else", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const films = localLibrary("lib_a1b2c3d4", "movie");
    const box = localLibrary("lib_c3d4e5f6", "mixed");
    await harness.store.update((state) => { state.libraries = [films, box]; });
    const generation = harness.store.mediaConnections()[0]!.generation;

    const rules = {
      movie: { subfolder: "Filmy/2024", layout: "flat" as const, libraryId: films.id },
      series: { subfolder: "", layout: "structured" as const, libraryId: box.id },
    };
    const stored = await harness.manager.patchLibrary(harness.admin, library.id, { downloadSettings: rules });
    assert.deepEqual(stored.downloadSettings, rules);
    assert.equal(harness.store.mediaConnections()[0]!.generation, generation, "storage rules bump no generation");

    // The rules survive a reload and an unrelated patch untouched.
    const reopened = new Store(harness.dir, harness.dir);
    await reopened.load();
    assert.deepEqual(reopened.remoteLibraries()[0]!.downloadSettings, rules, "the rules survive a reload");
    const renamed = await harness.manager.patchLibrary(harness.admin, library.id, { name: "Films" });
    assert.deepEqual(renamed.downloadSettings, rules, "an unrelated patch keeps the rules");

    // A `null` resets only the new rules; the legacy field, absent here, stays absent.
    const cleared = await harness.manager.patchLibrary(harness.admin, library.id, { downloadSettings: null });
    assert.equal("downloadSettings" in cleared, false, "null removes the rules");
    assert.equal("downloadSettings" in harness.store.remoteLibraries()[0]!, false, "and stores no empty field");
  });
});

test("editing one legacy mixed destination rule preserves the other unavailable slot", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "legacy-mixed", name: "Mixed", type: "mixed" });
    const remote = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "legacy-mixed" });
    const box = localLibrary("lib_c3d4e5f6", "mixed");
    const films = localLibrary("lib_a1b2c3d4", "movie");
    await harness.store.update((state) => { state.libraries = [box, films]; });
    await harness.manager.patchLibrary(harness.admin, remote.id, { downloadLibraryId: box.id });
    await harness.store.update((state) => { state.libraries = [films]; });
    const changed = await harness.manager.patchLibrary(harness.admin, remote.id, {
      downloadLibraryId: null,
      downloadSettings: { movie: { libraryId: films.id }, series: { libraryId: box.id } },
    });
    assert.equal(changed.downloadSettings!.movie.libraryId, films.id);
    assert.equal(changed.downloadSettings!.series.libraryId, box.id);
  });
});

test("storage rules are validated where they change, and an unavailable rule is preserved", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "music", name: "Music", type: "mixed" });
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const mixed = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "music" });
    const films = localLibrary("lib_a1b2c3d4", "movie");
    const shows = localLibrary("lib_b2c3d4e5", "series");
    const box = localLibrary("lib_c3d4e5f6", "mixed");
    const off = localLibrary("lib_d4e5f6a7", "movie", { enabled: false });
    await harness.store.update((state) => { state.libraries = [films, shows, box, off]; });

    // Both kind overrides are accepted on a mixed remote library: a movie slot may name a movie
    // library and a series slot a series library.
    const both = await harness.manager.patchLibrary(harness.admin, mixed.id, {
      downloadSettings: {
        movie: { subfolder: "F", layout: "flat", libraryId: films.id },
        series: { subfolder: "S", layout: "structured", libraryId: shows.id },
      },
    });
    assert.equal(both.downloadSettings!.movie.libraryId, films.id);
    assert.equal(both.downloadSettings!.series.libraryId, shows.id);

    const before = harness.store.remoteLibraries().find((entry) => entry.id === library.id)!;
    for (const value of [
      { movie: { subfolder: "x", libraryId: `rlib_${"a".repeat(32)}` } },
      { movie: { layout: "guess" } },
      { movie: { subfolder: 7 } },
      { movie: { libraryId: "not-a-handle" } },
      { movie: { extra: true } },
      { movie: "flat" },
      [],
      { movie: { subfolder: "/etc" } },
    ]) {
      await assert.rejects(
        harness.manager.patchLibrary(harness.admin, library.id, { downloadSettings: value as never }),
        { code: "invalid-input" },
        `the rules ${JSON.stringify(value)} are refused`,
      );
    }
    // A slot that changed to a library that cannot be written to is refused as well.
    await assert.rejects(harness.manager.patchLibrary(harness.admin, library.id, { downloadSettings: { movie: { libraryId: off.id } } as never }), { code: "invalid-input" });
    assert.deepEqual(harness.store.remoteLibraries().find((entry) => entry.id === library.id), before, "a refused patch writes nothing");

    // Once stored, a slot the patch echoes back unchanged is not re-validated: a library switched
    // off afterwards is preserved, so an unrelated edit never silently drops somebody's rule.
    const withRules = await harness.manager.patchLibrary(harness.admin, library.id, { downloadSettings: { movie: { libraryId: films.id } } });
    await harness.store.update((state) => { state.libraries = [{ ...films, enabled: false }, shows, box, off]; });
    const renamed = await harness.manager.patchLibrary(harness.admin, library.id, { name: "Renamed", downloadSettings: withRules.downloadSettings });
    assert.equal(renamed.downloadSettings!.movie.libraryId, films.id, "an unchanged, now-unavailable rule is preserved");
  });
});

test("a legacy handle and the new rules cannot change at once, and the atomic save is accepted", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const films = localLibrary("lib_a1b2c3d4", "movie");
    const box = localLibrary("lib_c3d4e5f6", "mixed");
    await harness.store.update((state) => { state.libraries = [films, box]; });

    // Both a non-null legacy handle and non-null rules at once is ambiguous and refused.
    await assert.rejects(
      harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: films.id, downloadSettings: { movie: { libraryId: box.id } } as never }),
      { code: "invalid-input" },
    );

    await harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: films.id });
    // The new UI's atomic save: the rules land and the legacy handle is cleared in one patch.
    const atomic = await harness.manager.patchLibrary(harness.admin, library.id, {
      downloadSettings: { movie: { subfolder: "Filmy", libraryId: box.id } },
      downloadLibraryId: null,
    });
    assert.equal("downloadLibraryId" in atomic, false, "the legacy handle is cleared with the rules");
    assert.equal(atomic.downloadSettings!.movie.libraryId, box.id);
    // An old client may still change the legacy field on its own, with no new rules to confuse it.
    const legacy = await harness.manager.patchLibrary(harness.admin, library.id, { downloadLibraryId: films.id });
    assert.equal(legacy.downloadLibraryId, films.id);
  });
});

test("a one-kind storage patch leaves the other slot, however unavailable, exactly as it stands", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "mixed", name: "Mixed", type: "mixed" });
    const remote = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "mixed" });
    const films = localLibrary("lib_a1b2c3d4", "movie");
    const shows = localLibrary("lib_b2c3d4e5", "series");
    const box = localLibrary("lib_c3d4e5f6", "mixed");
    await harness.store.update((state) => { state.libraries = [films, shows, box]; });
    await harness.manager.patchLibrary(harness.admin, remote.id, {
      downloadSettings: {
        movie: { subfolder: "Filmy", layout: "flat", libraryId: films.id },
        series: { subfolder: "Serialy", layout: "structured", libraryId: shows.id },
      },
    });

    // The series destination goes away, so re-validating it would refuse the whole patch.
    await harness.store.update((state) => { state.libraries = [films, box]; });
    const movieOnly = await harness.manager.patchLibrary(harness.admin, remote.id, { downloadSettings: { movie: { subfolder: "Nove", libraryId: box.id } } });
    assert.deepEqual(movieOnly.downloadSettings!.movie, { subfolder: "Nove", layout: "structured", libraryId: box.id }, "the named movie slot is a complete replacement");
    assert.deepEqual(movieOnly.downloadSettings!.series, { subfolder: "Serialy", layout: "structured", libraryId: shows.id }, "the untouched series slot keeps its unavailable target");

    // The symmetric case: a series-only patch leaves the movie slot alone.
    await harness.store.update((state) => { state.libraries = [shows, box]; });
    const seriesOnly = await harness.manager.patchLibrary(harness.admin, remote.id, { downloadSettings: { series: { libraryId: box.id } } });
    assert.deepEqual(seriesOnly.downloadSettings!.series, { subfolder: "", layout: "structured", libraryId: box.id }, "the named series slot is a complete replacement");
    assert.deepEqual(seriesOnly.downloadSettings!.movie, { subfolder: "Nove", layout: "structured", libraryId: box.id }, "the untouched movie slot is preserved");
  });
});

test("an empty storage payload changes nothing, stored or legacy", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "mixed", name: "Mixed", type: "mixed" });
    const remote = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "mixed" });
    const box = localLibrary("lib_c3d4e5f6", "mixed");
    await harness.store.update((state) => { state.libraries = [box]; });

    // A library with stored rules keeps them.
    const seeded = await harness.manager.patchLibrary(harness.admin, remote.id, { downloadSettings: { movie: { subfolder: "Filmy", libraryId: box.id } } });
    const empty = await harness.manager.patchLibrary(harness.admin, remote.id, { downloadSettings: {} });
    assert.deepEqual(empty.downloadSettings, seeded.downloadSettings, "an empty object leaves the stored rules alone");

    // A reset library with only the legacy handle keeps it: the new seed is not materialised.
    await harness.manager.patchLibrary(harness.admin, remote.id, { downloadSettings: null });
    await harness.manager.patchLibrary(harness.admin, remote.id, { downloadLibraryId: box.id });
    const legacy = await harness.manager.patchLibrary(harness.admin, remote.id, { downloadSettings: {} });
    assert.equal("downloadSettings" in legacy, false, "an empty object does not materialise the legacy seed");
    assert.equal(legacy.downloadLibraryId, box.id, "and keeps the legacy handle");
  });
});

test("a named kind is a complete slot, with omitted fields defaulted", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    seedLibrary(harness, "lib-1", [movie("m1")]);
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const box = localLibrary("lib_c3d4e5f6", "mixed");
    await harness.store.update((state) => { state.libraries = [box]; });
    await harness.manager.patchLibrary(harness.admin, library.id, { downloadSettings: { movie: { subfolder: "Old", layout: "flat", libraryId: box.id } } });
    const replaced = await harness.manager.patchLibrary(harness.admin, library.id, { downloadSettings: { movie: { libraryId: box.id } } });
    assert.deepEqual(replaced.downloadSettings!.movie, { subfolder: "", layout: "structured", libraryId: box.id }, "a named slot drops fields the payload omits");
    assert.deepEqual(replaced.downloadSettings!.series, { subfolder: "", layout: "structured" }, "and the untouched series slot stays the default");
  });
});

/** One attached movie library with a warm membership proof: the listing already proved both
 *  items to sit in it, so the reads below are the ordinary detail and version calls alone. */
const warmLibrary = async (harness: Harness) => {
  const connection = await connect(harness);
  harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "movie" });
  harness.server.items["lib-1"] = [movie("m1"), movie("m2")];
  for (const item of [movie("m1"), movie("m2")]) {
    harness.server.detailOf[item.id] = item;
    harness.server.ancestorsOf[item.id] = ["lib-1"];
    harness.server.versionsOf[item.id] = [{ id: `v-${item.id}` }];
  }
  const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
  await harness.manager.browseDirectory(harness.admin, library.id, {});
  return { connection, library };
};

test("a warm library's ordinary detail and version reads cost one row and one version list", async () => {
  let now = 2_000_000;
  await withHarness(async (harness) => {
    const { library } = await warmLibrary(harness);
    const before = { detail: providerCalls(harness, "detail"), versions: providerCalls(harness, "versions") };
    const [first, second, third, versions] = await Promise.all([
      harness.manager.itemDetail(harness.admin, library.id, "m2"),
      harness.manager.itemDetail(harness.admin, library.id, "m2"),
      harness.manager.itemDetail(harness.admin, library.id, "m2"),
      harness.manager.itemVersions(harness.admin, library.id, "m2"),
    ]);
    assert.equal(providerCalls(harness, "detail") - before.detail, 1, "three detail reads and a versions read cost one row");
    assert.equal(providerCalls(harness, "versions") - before.versions, 1, "and one version list");
    for (const detail of [first, second, third]) assert.equal(detail.item.id, "m2");
    assert.deepEqual(versions.versions.map((version) => version.id), ["v-m2"]);

    // The window hands out a clone of what it stored, never the stored row itself. The provider's
    // new version list is read once the window it replaced has ended.
    now += 30_000;
    harness.server.versionsOf["m2"] = [{ id: "v-m2", externalSubtitles: [{ index: 1, language: "eng" }] }];
    const again = await harness.manager.itemDetail(harness.admin, library.id, "m2");
    const againVersions = await harness.manager.itemVersions(harness.admin, library.id, "m2");
    assert.deepEqual(againVersions.versions[0]!.externalSubtitles, [{ index: 1, language: "eng" }]);
    const held = { detail: providerCalls(harness, "detail"), versions: providerCalls(harness, "versions") };
    assert.equal(again.item.name, "Movie m2");
    again.item.name = "mutated";
    againVersions.versions[0]!.externalSubtitles![0]!.language = "mutated";
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "m2")).item.name, "Movie m2", "a consumer never reaches into the window");
    const reread = await harness.manager.itemVersions(harness.admin, library.id, "m2");
    assert.deepEqual(reread.versions[0]!.externalSubtitles, [{ index: 1, language: "eng" }], "and neither does a nested field");
    assert.deepEqual({ detail: providerCalls(harness, "detail"), versions: providerCalls(harness, "versions") }, held, "a repeat inside the window reads nothing upstream");
  }, { clock: () => now });
});

test("the ordinary window ends exactly at thirty seconds and never slides", async () => {
  let now = 1_000_000;
  await withHarness(async (harness) => {
    const { library } = await warmLibrary(harness);
    await harness.manager.itemDetail(harness.admin, library.id, "m1");
    const read = providerCalls(harness, "detail");

    now += 29_999;
    harness.server.detailOf["m1"] = { ...movie("m1"), name: "Moved" };
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "m1")).item.name, "Movie m1", "a hit inside the window serves what was stored");
    assert.equal(providerCalls(harness, "detail"), read, "and reads nothing upstream");

    // The hit above did not move the window: it started when the read completed.
    now += 1;
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "m1")).item.name, "Moved", "the window ends at thirty seconds");
    assert.equal(providerCalls(harness, "detail"), read + 1, "and costs exactly one fresh row");

    // The sources behind the same title share the row the detail read just stored.
    const versions = providerCalls(harness, "versions");
    assert.deepEqual((await harness.manager.itemVersions(harness.admin, library.id, "m1")).versions.map((entry) => entry.id), ["v-m1"]);
    assert.equal(providerCalls(harness, "detail"), read + 1, "a versions read never repeats the row");
    assert.equal(providerCalls(harness, "versions"), versions + 1);
  }, { clock: () => now });
});

test("the ordinary window is bound to the actor, the library and the live grant", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "movie" });
    harness.server.libraries.push({ id: "lib-2", name: "Library lib-2", type: "movie" });
    const first = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const second = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-2" });
    await harness.manager.patchLibrary(harness.admin, first.id, { allowedUsers: [BOB] });
    harness.server.detailOf["m1"] = movie("m1");
    harness.server.ancestorsOf["m1"] = ["lib-1", "lib-2"];

    await harness.manager.itemDetail(harness.admin, first.id, "m1");
    const read = providerCalls(harness, "detail");

    // The same provider item under another library of the same connection is another answer.
    await harness.manager.itemDetail(harness.admin, second.id, "m1");
    assert.equal(providerCalls(harness, "detail"), read + 1, "another library never reads this one's window");
    // So is the same item read by another account.
    await harness.manager.itemDetail(harness.bob, first.id, "m1");
    assert.equal(providerCalls(harness, "detail"), read + 2, "another actor reads its own row");
    await harness.manager.itemDetail(harness.bob, first.id, "m1");
    assert.equal(providerCalls(harness, "detail"), read + 2, "and its own row is held for it");
    await harness.manager.itemDetail(harness.admin, first.id, "m1");
    assert.equal(providerCalls(harness, "detail"), read + 2, "and this one's row is still held");

    // A grant change drops the runtime with its window, so neither the row nor the account that
    // lost the grant survives it.
    await harness.manager.patchLibrary(harness.admin, first.id, { allowedUsers: [] });
    assert.equal(metadataWindow(harness).size, 0, "a grant change takes the window with it");
    await assert.rejects(harness.manager.itemDetail(harness.bob, first.id, "m1"), { code: "not-found" });
    await assert.rejects(harness.manager.itemVersions(harness.bob, first.id, "m1"), { code: "not-found" });

    // A rotated secret is a new actor stamp: the old one refuses and the new one reads afresh.
    await harness.store.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === ADA ? { ...user, secret: "rotated" } : user);
    });
    await assert.rejects(harness.manager.itemDetail(harness.admin, first.id, "m1"), { status: 401 }, "a stale stamp never serves the window");
    const rotated: MediaServerAuthority = { actor: { id: ADA, secret: "rotated" }, assertCurrent: () => undefined };
    await harness.manager.itemDetail(rotated, first.id, "m1");
    assert.equal(providerCalls(harness, "detail"), read + 3, "the new stamp reads its own row");
  });
});

test("a revoked subscriber refuses while the other subscriber of the same read still answers", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await warmLibrary(harness);
    const before = providerCalls(harness, "detail");
    const held = deferred();
    const entered = deferred();
    let live = true;
    const revoked: MediaServerAuthority = {
      actor: { id: ADA, secret: admin.secret },
      assertCurrent: () => { if (!live) throw new ResourceError(401, "AUTH_REQUIRED"); },
    };
    harness.server.nudge = { op: "detail", wait: held.promise, entered: () => entered.resolve() };
    const refused = harness.manager.itemDetail(revoked, library.id, "m2").then(() => undefined, (error: unknown) => error);
    const allowed = harness.manager.itemDetail(harness.admin, library.id, "m2");
    await until(() => sharedRead(harness, connection.id, "detail")?.subscribers === 2);
    await entered.promise;
    live = false;
    held.resolve();
    harness.server.nudge = undefined;
    const outcome = await refused;
    assert.ok(outcome instanceof ResourceError, "the revoked subscriber refuses");
    assert.equal(outcome.status, 401);
    assert.equal((await allowed).item.id, "m2", "the subscriber that is still authorized keeps the answer");
    assert.equal(providerCalls(harness, "detail"), before + 1, "one shared read served both");
  });
});

test("one subscriber's abort leaves the other, and the last abort cancels the read", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await warmLibrary(harness);
    const start = providerCalls(harness, "detail");
    const gate = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "detail", wait: gate.promise, entered: () => entered.resolve() };
    const leaving = new AbortController();
    const leavingRead = harness.manager.itemDetail(harness.admin, library.id, "m1", leaving.signal).then(() => undefined, (error: unknown) => error);
    const staying = harness.manager.itemDetail(harness.admin, library.id, "m1");
    await until(() => sharedRead(harness, connection.id, "detail")?.subscribers === 2);
    await entered.promise;
    leaving.abort();
    gate.resolve();
    harness.server.nudge = undefined;
    const outcome = await leavingRead;
    assert.ok(outcome instanceof MediaServerError);
    assert.equal(outcome.code, "cancelled");
    assert.equal((await staying).item.name, "Movie m1", "the read carries on for the subscriber that stayed");
    assert.equal(providerCalls(harness, "detail"), start + 1, "and it was still one row");

    // Two subscribers of a fresh read leave together: the read goes with them, and the retry
    // starts its own instead of joining the cancelled one.
    const second = deferred();
    const started = deferred();
    harness.server.nudge = { op: "detail", wait: second.promise, entered: () => started.resolve() };
    const firstLeft = new AbortController();
    const secondLeft = new AbortController();
    const abandoned = harness.manager.itemDetail(harness.admin, library.id, "m2", firstLeft.signal).then(() => undefined, (error: unknown) => error);
    const alsoAbandoned = harness.manager.itemDetail(harness.admin, library.id, "m2", secondLeft.signal).then(() => undefined, (error: unknown) => error);
    await until(() => sharedRead(harness, connection.id, "detail")?.subscribers === 2);
    await started.promise;
    firstLeft.abort();
    secondLeft.abort();
    assert.equal(sharedRead(harness, connection.id, "detail"), undefined, "the last subscriber took the read with it");
    second.resolve();
    harness.server.nudge = undefined;
    assert.equal((await abandoned as MediaServerError).code, "cancelled");
    assert.equal((await alsoAbandoned as MediaServerError).code, "cancelled");

    const before = providerCalls(harness, "detail");
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "m2")).item.id, "m2", "the retry reads the provider itself");
    assert.equal(providerCalls(harness, "detail"), before + 1);
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "m2")).item.id, "m2", "and keeps what it read");
    assert.equal(providerCalls(harness, "detail"), before + 1, "a cancelled read leaves nothing behind");

    // A read that fails is never kept either.
    harness.server.detailOf["m3"] = movie("m3");
    harness.server.ancestorsOf["m3"] = ["lib-1"];
    harness.server.errors.detail = new MediaServerError("forbidden", "no", 403);
    await assert.rejects(harness.manager.itemDetail(harness.admin, library.id, "m3"), { code: "forbidden" });
    delete harness.server.errors.detail;
    const failed = providerCalls(harness, "detail");
    await harness.manager.itemDetail(harness.admin, library.id, "m3");
    assert.equal(providerCalls(harness, "detail"), failed + 1, "the failure left no answer behind");
  });
});

test("a row that lands after its runtime was invalidated neither repopulates nor evicts", async () => {
  let now = 0;
  await withHarness(async (harness) => {
    const { library } = await warmLibrary(harness);
    harness.server.detailOf["m3"] = movie("m3");
    harness.server.ancestorsOf["m3"] = ["lib-1"];

    const gate = deferred();
    const entered = deferred();
    harness.server.nudge = { op: "detail", wait: gate.promise, entered: () => entered.resolve() };
    const late = harness.manager.itemDetail(harness.admin, library.id, "m1").then(() => "served", (error: unknown) => error);
    await entered.promise;
    harness.server.nudge = undefined;

    // Another read's 401 drops the runtime and every window under it.
    harness.server.errors.detail = new MediaServerError("authentication-required", "401", 401);
    await assert.rejects(harness.manager.itemDetail(harness.admin, library.id, "m3"), { code: "authentication-required" });
    delete harness.server.errors.detail;
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "reauthentication-required");

    // The new runtime reads a newer row and keeps it.
    now = 5 * 60_000;
    harness.server.detailOf["m1"] = { ...movie("m1"), name: "Newer" };
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "m1")).item.name, "Newer");
    const kept = providerCalls(harness, "detail");

    // The abandoned read lands now: it may answer its own caller, but nothing of it is kept.
    harness.server.detailOf["m1"] = { ...movie("m1"), name: "Later" };
    gate.resolve();
    await late;
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "m1")).item.name, "Newer", "the newer answer is still the one held");
    assert.equal(providerCalls(harness, "detail"), kept, "and the late read cost no provider call of its own");
  }, { clock: () => now });
});

test("an authentication-required read from a miss drops the runtime, its window and its status", async () => {
  let now = 0;
  await withHarness(async (harness) => {
    const { library } = await warmLibrary(harness);
    harness.server.detailOf["m3"] = movie("m3");
    harness.server.ancestorsOf["m3"] = ["lib-1"];
    await harness.manager.itemDetail(harness.admin, library.id, "m1");
    assert.equal(metadataWindow(harness).size, 1, "the window holds the row it read");

    harness.server.errors.detail = new MediaServerError("authentication-required", "401", 401);
    await assert.rejects(harness.manager.itemDetail(harness.admin, library.id, "m3"), { code: "authentication-required" });
    delete harness.server.errors.detail;
    assert.equal((await harness.manager.listConnections(harness.admin)).connections[0]!.status, "reauthentication-required");
    assert.equal(metadataWindow(harness).size, 0, "the dropped runtime took its window with it");
    assert.equal(metadataBytes(harness), 0);

    const before = providerCalls(harness, "detail");
    now = 5 * 60_000;
    await harness.manager.itemDetail(harness.admin, library.id, "m1");
    assert.equal(providerCalls(harness, "detail"), before + 1, "the row is read again, never re-served");
  }, { clock: () => now });
});

test("closing the manager empties the ordinary window", async () => {
  const harness = await mount();
  try {
    const { library } = await warmLibrary(harness);
    await harness.manager.itemVersions(harness.admin, library.id, "m1");
    assert.equal(metadataWindow(harness).size, 2, "the row and its version list are held");
    assert.ok(metadataBytes(harness) > 0);
    await harness.manager.close();
    assert.equal(metadataWindow(harness).size, 0);
    assert.equal(metadataBytes(harness), 0);
  } finally {
    await harness.close();
  }
});

test("the ordinary window holds at most 256 answers, evicting the oldest", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "movie" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const ids = Array.from({ length: 257 }, (_, index) => `m${index}`);
    for (const id of ids) {
      harness.server.detailOf[id] = movie(id);
      harness.server.ancestorsOf[id] = ["lib-1"];
    }
    for (const id of ids) await harness.manager.itemDetail(harness.admin, library.id, id);
    assert.equal(metadataWindow(harness).size, 256, "the window keeps its bound");

    const read = providerCalls(harness, "detail");
    await harness.manager.itemDetail(harness.admin, library.id, "m0");
    assert.equal(providerCalls(harness, "detail"), read + 1, "the oldest answer was evicted");
    assert.equal(metadataWindow(harness).size, 256, "and the window is still bounded");
    await harness.manager.itemDetail(harness.admin, library.id, "m2");
    assert.equal(providerCalls(harness, "detail"), read + 1, "the answers after it are still held");
  });
});

test("the ordinary window keeps its byte budget and never stores an oversized answer", async () => {
  await withHarness(async (harness) => {
    const connection = await connect(harness);
    harness.server.libraries.push({ id: "lib-1", name: "Library lib-1", type: "movie" });
    const library = await harness.manager.attachLibrary(harness.admin, connection.id, { remoteId: "lib-1" });
    const big = (id: string, bytes: number): ProviderItem => ({ id, name: `Movie ${id}`, type: "movie", providerIds: {}, overview: "x".repeat(bytes) });
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    for (const id of ids) {
      harness.server.detailOf[id] = big(id, 1024 * 1024);
      harness.server.ancestorsOf[id] = ["lib-1"];
    }
    for (const id of ids) await harness.manager.itemDetail(harness.admin, library.id, id);
    assert.ok(metadataBytes(harness) <= 8 * 1024 * 1024, `the window stays inside its budget (${metadataBytes(harness)})`);

    const read = providerCalls(harness, "detail");
    await harness.manager.itemDetail(harness.admin, library.id, "a");
    assert.equal(providerCalls(harness, "detail"), read + 1, "the oldest megabyte was evicted");
    await harness.manager.itemDetail(harness.admin, library.id, "i");
    assert.equal(providerCalls(harness, "detail"), read + 1, "the newest answer is still held");

    // An answer past the whole budget on its own is served, kept nowhere and evicts nothing.
    const held = { entries: metadataWindow(harness).size, bytes: metadataBytes(harness) };
    harness.server.detailOf["huge"] = big("huge", 9 * 1024 * 1024);
    harness.server.ancestorsOf["huge"] = ["lib-1"];
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "huge")).item.id, "huge");
    assert.deepEqual({ entries: metadataWindow(harness).size, bytes: metadataBytes(harness) }, held, "an oversized answer is not stored");
    const after = providerCalls(harness, "detail");
    await harness.manager.itemDetail(harness.admin, library.id, "i");
    assert.equal(providerCalls(harness, "detail"), after, "and its neighbours still answer from the window");
  });
});

test("a match, a revalidation and a download proof read the provider behind the window", async () => {
  await withHarness(async (harness) => {
    const { connection, library } = await seedMatchLibrary(harness, [{ id: "m1", name: "Alien", type: "movie", providerIds: { imdb: "tt1" } }]);
    harness.server.versionsOf["m1"] = [{ id: "v1" }];
    await harness.manager.itemDetail(harness.admin, library.id, "m1");
    assert.deepEqual((await harness.manager.itemVersions(harness.admin, library.id, "m1")).versions.map((version) => version.id), ["v1"]);

    // The provider swaps the file versions behind the item.
    harness.server.versionsOf["m1"] = [{ id: "v2" }];
    assert.deepEqual((await harness.manager.itemVersions(harness.admin, library.id, "m1")).versions.map((version) => version.id), ["v1"], "the ordinary read still serves its window");
    const matched = await harness.manager.matchedVersions(harness.admin, library.id, "movie", "tt1");
    assert.deepEqual(matched.flatMap((entry) => entry.versions.map((version) => version.id)), ["v2"], "the match reads the provider");
    const stale = refFor(harness, connection.id, library.id, "m1", "v1");
    await assert.rejects(harness.manager.revalidateOriginal(harness.admin, stale), { code: "not-found" }, "a source the provider dropped is refused");
    await harness.manager.revalidateOriginal(harness.admin, { ...stale, mediaSourceId: "v2" });
    await assert.rejects(harness.manager.openOriginal(harness.admin, stale, { method: "GET" }), { code: "not-found" }, "the playback guard reads the provider too");

    // The provider moves the item off the matched id.
    harness.server.detailOf["m1"] = movie("m1", "Alien");
    assert.deepEqual(await harness.manager.matchingItems(harness.admin, library.id, "movie", "tt1"), [], "a fresh match never trusts the window");
    assert.equal((await harness.manager.itemDetail(harness.admin, library.id, "m1")).item.id, "m1", "which is still holding the row it read");
  });
});

test("searchLibrary reads the library root in titles mode and keeps its own cursor", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "search-root", "mixed");
    harness.server.directoryOverride = (_parent, options) => options.cursor === undefined
      ? { items: [movie("m1")], total: 2, cursor: "provider-1" }
      : { items: [movie("m2")], total: 2 };

    const first = await harness.manager.searchLibrary(harness.admin, library.id, { search: "alien", kind: "all" });
    const firstCall = harness.server.directoryCalls.at(-1)!;
    assert.equal(firstCall.parentId, "search-root", "the root, not a remembered browse folder");
    assert.deepEqual(firstCall.options, {
      mode: "titles", limit: 20, search: "alien", searchTypes: "all",
    });
    assert.deepEqual(first.items.map((item) => item.id), ["m1"]);
    assert.ok(first.cursor);

    const second = await harness.manager.searchLibrary(harness.admin, library.id, {
      search: "alien", kind: "all", cursor: first.cursor,
    });
    assert.equal(harness.server.directoryCalls.at(-1)!.options.cursor, "provider-1");
    assert.deepEqual(second.items.map((item) => item.id), ["m2"]);
  });
});

test("searchLibrary refuses a browse cursor and a cursor from another kind", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "search-root", "mixed");
    harness.server.directoryOverride = (_parent, options) => options.cursor === undefined
      ? { items: [movie("m1")], total: 2, cursor: "provider-1" }
      : { items: [movie("m2")], total: 2 };

    const browse = await harness.manager.browseDirectory(harness.admin, library.id, {});
    assert.ok(browse.cursor);
    const before = harness.server.directoryCalls.length;
    await assert.rejects(
      harness.manager.searchLibrary(harness.admin, library.id, {
        search: "alien", kind: "all", cursor: browse.cursor,
      }),
      { code: "stale-generation" },
      "a browse cursor is refused before a provider call",
    );
    assert.equal(harness.server.directoryCalls.length, before);

    const movieSearch = await harness.manager.searchLibrary(harness.admin, library.id, {
      search: "alien", kind: "movie",
    });
    assert.ok(movieSearch.cursor);
    const held = harness.server.directoryCalls.length;
    await assert.rejects(
      harness.manager.searchLibrary(harness.admin, library.id, {
        search: "alien", kind: "series", cursor: movieSearch.cursor,
      }),
      { code: "stale-generation" },
      "a search cursor belongs to one kind",
    );
    assert.equal(harness.server.directoryCalls.length, held);
    await assert.rejects(
      harness.manager.searchLibrary(harness.admin, library.id, {
        search: "other", kind: "movie", cursor: movieSearch.cursor,
      }),
      { code: "stale-generation" },
      "and to one query",
    );
  });
});

test("searchLibrary reads the root even after a nested browse", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "search-root", "mixed");
    harness.server.directories["search-root"] = [folder("folder-a")];
    harness.server.detailOf["folder-a"] = folder("folder-a", { parentId: "search-root" });
    harness.server.ancestorsOf["folder-a"] = ["search-root"];
    harness.server.directories["folder-a"] = [movie("nested")];
    await harness.manager.browseDirectory(harness.admin, library.id, { parentId: "folder-a" });

    harness.server.directoryOverride = () => ({ items: [movie("m1")], total: 1 });
    await harness.manager.searchLibrary(harness.admin, library.id, { search: "alien", kind: "all" });
    assert.equal(harness.server.directoryCalls.at(-1)!.parentId, "search-root");
  });
});

test("searchLibrary proves a nested parent and binds it in its cursor", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "search-root", "mixed");
    harness.server.detailOf["folder-a"] = folder("folder-a", { parentId: "search-root" });
    harness.server.ancestorsOf["folder-a"] = ["search-root"];
    harness.server.directoryOverride = (_parent, options) => options.cursor === undefined
      ? { items: [movie("m1")], total: 2, cursor: "provider-1" }
      : { items: [movie("m2")], total: 2 };

    const first = await harness.manager.searchLibrary(harness.admin, library.id, {
      search: "alien", kind: "all", parentId: "folder-a",
    });
    const firstCall = harness.server.directoryCalls.at(-1)!;
    assert.equal(firstCall.parentId, "folder-a");
    assert.deepEqual(firstCall.options, {
      mode: "titles", limit: 20, search: "alien", searchTypes: "all",
    });
    assert.deepEqual(first.items.map((item) => item.id), ["m1"]);
    assert.ok(first.cursor);

    const second = await harness.manager.searchLibrary(harness.admin, library.id, {
      search: "alien", kind: "all", parentId: "folder-a", cursor: first.cursor,
    });
    assert.deepEqual(second.items.map((item) => item.id), ["m2"]);

    const before = harness.server.directoryCalls.length;
    await assert.rejects(
      harness.manager.searchLibrary(harness.admin, library.id, {
        search: "alien", kind: "all", cursor: first.cursor,
      }),
      { code: "stale-generation" },
      "a cursor minted for a folder is refused at the root",
    );
    assert.equal(harness.server.directoryCalls.length, before);

    harness.server.detailOf["outside"] = folder("outside");
    harness.server.ancestorsOf["outside"] = ["another-library"];
    await assert.rejects(
      harness.manager.searchLibrary(harness.admin, library.id, {
        search: "alien", kind: "all", parentId: "outside",
      }),
      { code: "not-found" },
      "a parent outside the library is refused as browsing refuses it",
    );
  });
});

test("canSearchLibrary follows the grant and the connection generation", async () => {
  await withHarness(async (harness) => {
    const library = await directoryLibrary(harness, "search-root", "mixed");
    const connection = harness.store.mediaConnections()[0]!;
    const generation = harness.manager.searchLibraryGeneration(library.id);
    assert.equal(generation, connection.generation);
    assert.equal(harness.manager.canSearchLibrary(ADA, library.id, generation!), true);
    await harness.manager.patchLibrary(harness.admin, library.id, { showInSearch: false });
    assert.equal(harness.store.remoteLibraries()[0]!.showInSearch, false);
    assert.equal(harness.manager.canSearchLibrary(ADA, library.id, harness.manager.searchLibraryGeneration(library.id)!), false, "a library out of search closes the source");
    await harness.manager.patchLibrary(harness.admin, library.id, { showInSearch: true });
    assert.equal(harness.manager.canSearchLibrary(ADA, library.id, harness.manager.searchLibraryGeneration(library.id)!), true);

    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [BOB] });
    const bobGeneration = harness.manager.searchLibraryGeneration(library.id)!;
    assert.equal(harness.manager.canSearchLibrary(BOB, library.id, bobGeneration), true);
    await harness.manager.patchLibrary(harness.admin, library.id, { allowedUsers: [] });
    const removedGeneration = harness.manager.searchLibraryGeneration(library.id)!;
    assert.equal(harness.manager.canSearchLibrary(BOB, library.id, removedGeneration), false, "a removed grant closes the source");

    await harness.manager.patchConnection(harness.admin, connection.id, { enabled: false });
    const changed = harness.manager.searchLibraryGeneration(library.id);
    assert.notEqual(changed, removedGeneration);
    assert.equal(harness.manager.canSearchLibrary(ADA, library.id, removedGeneration), false, "an old generation is stale");
  });
});
