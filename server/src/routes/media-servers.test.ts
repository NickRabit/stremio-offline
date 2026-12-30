import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { composeMosaic, MosaicCache } from "../mosaic.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { configureClientAddresses, installedClientAddressConfig } from "../client-address.js";
import { messageKeyOf } from "../errors.js";
import { MediaResources, ResourceError } from "../media-resources.js";
import { MediaServerManager } from "../media-server-manager.js";
import { remoteIdsMatch } from "../media-server-match.js";
import { MediaServerMarks } from "../media-server-marks.js";
import { ratingOf, withRating } from "../title-rating.js";
import { MediaServerMatching } from "../media-server-match-title.js";
import type { ChangeRights, MatchQuery, ProviderMatch } from "../remote-matching.js";
import { MediaServerDeletions, type ServerTitles } from "../media-server-delete.js";
import { MediaServerMoves } from "../media-server-moves.js";
import type { LibraryOp, OpsResult, OpsState } from "../library-ops.js";
import { createLibraryRights } from "../library-rights.js";
import type { TitleUnit } from "../library-match.js";
import { MediaServerPersonal } from "../media-server-personal.js";
import type { MediaServerPlaybackReporter, PlaybackReport } from "../media-server-playing.js";
import type { MediaServerProvider, ProviderItem, ProviderLibrary, ProviderTarget, ProviderVersion, RemoteAccountPolicy } from "../media-server-provider.js";
import { MediaServerSources } from "../media-server-sources.js";
import { MediaServerSecrets } from "../media-server-secrets.js";
import type { MediaServerTransport } from "../media-server-security.js";
import { keepsFavorites, keepsRatings, MediaServerError, remoteProgressKey, type MediaServerKind, type MediaServerKindCapabilities } from "../media-server-types.js";
import type { LibraryCandidate, LibraryCandidateSource } from "../library-candidates.js";
import { roleMiddleware } from "../roles.js";
import type { ProviderDeletion } from "../remote-deletion.js";
import { placeKey, type PlacedFile, type PlaceHint } from "../remote-places.js";
import { restrictedMiddleware } from "../restricted.js";
import { SOURCE_PROFILE_IDS } from "../source-profiles.js";
import { Store } from "../store.js";
import { emptyUserData, type UserData, type UserRecord } from "../users.js";
import type { RouteContext } from "./context.js";
import { registerMediaServerRoutes } from "./media-servers.js";

const ADA = "usr_00000001";
const BOB = "usr_00000002";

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

const movie = (id: string, name = `Movie ${id}`): ProviderItem => ({ id, name, type: "movie", providerIds: {} });

class FakeServer {
  serverId = "server-1";
  accountId = "user-1";
  policy: RemoteAccountPolicy = { disabled: false, mediaPlayback: true, allFolders: true, folderIds: [], hasAdditionalRestrictions: false };
  libraries: ProviderLibrary[] = [{ id: "lib-1", name: "Films", type: "movie" }];
  items: Record<string, ProviderItem[]> = { "lib-1": [movie("m1", "Alien")] };
  directories: Record<string, ProviderItem[]> = {};
  directoryCalls: Array<{ parentId: string; target: ProviderTarget; options: Record<string, unknown> }> = [];
  matchCalls: Array<{ ids: unknown; type: string; nameHint?: string }> = [];
  detailOf: Record<string, ProviderItem> = { m1: movie("m1", "Alien") };
  ancestorsOf: Record<string, string[]> = { m1: ["lib-1"] };
  versionsOf: Record<string, ProviderVersion[]> = { m1: [{ id: "v1", name: "1080p" }] };
  errors: Record<string, MediaServerError> = {};
  calls: string[] = [];
  nudge: { op: string; wait: Promise<void>; entered?: () => void } | undefined;
  artworkRequests: Array<Record<string, unknown>> = [];
  artwork: { bytes: Uint8Array; contentType: string } | undefined;
  rights: ChangeRights = { delete: "all", identify: true, refresh: true };
  matches: ProviderMatch[] = [];
  twin: { id: string; episodeIds: string[] } | undefined;
  queries: MatchQuery[] = [];
  applied: Array<[string, ProviderMatch]> = [];
  onApply: ((itemId: string, match: ProviderMatch) => void) | undefined;
  refreshed: string[] = [];
  marks: Array<[string, string, boolean | number | null]> = [];
  /** Titles whose marks the server refuses. */
  refusing = new Set<string>();
  deletion: Partial<ProviderDeletion> = {};
  /** Remote library ids whose folders meet what a delete takes. */
  holding: string[] = [];
  /** Titles the server was told to delete, whatever came of it. */
  deleted: string[] = [];
  onDelete: ((itemId: string) => void) | undefined;
  /** Every file of the server, and what it was asked to look at. */
  files: PlacedFile[] = [];
  asked: Array<{ paths: string[]; gone: boolean; whole?: boolean }> = [];
  searchedIn: string[] = [];
  /** What the searches by place were told about the title. */
  hints: PlaceHint[] = [];

  async run(operation: string): Promise<void> {
    this.calls.push(operation);
    const error = this.errors[operation];
    if (error) throw error;
    if (this.nudge?.op === operation) { this.nudge.entered?.(); await this.nudge.wait; }
  }
}

const provider = (server: FakeServer): MediaServerProvider => ({
  verifyIdentity: async () => { await server.run("info"); return { serverId: server.serverId, version: "1" }; },
  authenticate: async () => { await server.run("login"); return { serverId: server.serverId, accountId: server.accountId, token: "token-1" }; },
  logout: async () => { await server.run("logout"); },
  currentAccount: async () => { await server.run("user"); return { accountId: server.accountId, policy: structuredClone(server.policy) }; },
  listLibraries: async () => { await server.run("views"); return structuredClone(server.libraries); },
  pageItems: async (_token, _account, target, _library) => { await server.run("items"); return { items: structuredClone(server.items[target.id] ?? []), total: (server.items[target.id] ?? []).length }; },
  pageDirectory: async (_token, _account, target, _library, options) => {
    await server.run("directory");
    server.directoryCalls.push({ parentId: target.id, target, options: options as unknown as Record<string, unknown> });
    const base = server.directories[target.id] ?? server.items[target.id] ?? [];
    const needle = options?.search?.toLowerCase();
    const wanted = options?.type;
    const all = base.filter((item) =>
      (wanted === undefined || item.type === wanted)
      && (needle === undefined || needle.length === 0 || item.name.toLowerCase().includes(needle)));
    return { items: structuredClone(all), total: all.length };
  },
  findByProviderIds: async (_token, _account, target, _library, ids, type, nameHint) => {
    await server.run("find");
    server.matchCalls.push({ ids: structuredClone(ids), type, ...(nameHint === undefined ? {} : { nameHint }) });
    return structuredClone((server.items[target.id] ?? []).filter((item) => item.type === type && remoteIdsMatch(ids, item.providerIds)));
  },
  detail: async (_token, _account, itemId) => { await server.run("detail"); const item = server.detailOf[itemId]; if (!item) throw new MediaServerError("not-found", "missing"); return structuredClone(item); },
  inLibrary: async (_token, _account, itemId, library) => {
    await server.run("ancestors");
    return (server.ancestorsOf[itemId] ?? []).includes(library.remoteId);
  },
  versions: async (_token, _account, itemId) => { await server.run("versions"); return structuredClone(server.versionsOf[itemId] ?? []); },
  playbackInfo: async (_token, _account, itemId) => {
    await server.run("playbackInfo");
    return {
      mediaSources: (server.versionsOf[itemId] ?? []).map((version) => ({
        id: version.id,
        supportsDirectPlay: true,
        supportsDirectStream: false,
        supportsTranscoding: false,
      })),
    };
  },
  reportPlayback: async () => { throw new Error("unused"); },
  changeRights: async () => { await server.run("changeRights"); return server.rights; },
  searchMatches: async (_token, _item, query) => { server.queries.push(query); await server.run("searchMatches"); return structuredClone(server.matches); },
  matchTwin: async () => { await server.run("matchTwin"); return server.twin; },
  applyMatch: async (_token, itemId, match) => {
    server.applied.push([itemId, match]);
    if (server.onApply) server.onApply(itemId, match);
    else server.detailOf[itemId] = { ...server.detailOf[itemId]!, name: match.name, providerIds: { imdb: match.ids!.Imdb! } };
    await server.run("applyMatch");
  },
  setMark: async (_token, _account, itemId, mark, on) => { await server.run("setMark"); if (server.refusing.has(itemId)) throw new MediaServerError("unavailable", "no", 500); server.marks.push([itemId, mark, on]); },
  setRating: async (_token, _account, itemId, rating) => { await server.run("setMark"); server.marks.push([itemId, "rating", rating]); },
  refreshItem: async (_token, itemId) => { server.refreshed.push(itemId); await server.run("refreshItem"); },
  deletion: async (_token, _account, itemId) => {
    await server.run("deletion");
    const item = server.detailOf[itemId];
    if (!item) throw new MediaServerError("not-found", "missing", 404);
    return structuredClone({ item, episodeIds: [], versions: 1, files: ["/srv/films/Alien/alien.mkv"], stamp: ["one"], ...server.deletion });
  },
  placement: async (_token, _account, itemId) => {
    await server.run("placement");
    const item = server.detailOf[itemId];
    if (!item) throw new MediaServerError("not-found", "missing", 404);
    return structuredClone({ item, files: server.files.filter((file) => file.itemId === itemId || file.seriesId === itemId) });
  },
  placeSample: async () => { await server.run("placeSample"); return structuredClone(server.files); },
  findPlaced: async (_token, _account, library, paths, hint) => {
    server.hints.push(hint);
    await server.run("findPlaced");
    server.searchedIn.push(library.remoteId);
    return structuredClone(server.files.filter((file) => paths.some((place) => placeKey(place) === placeKey(file.path))));
  },
  lookAgain: async (_token, places, { gone, whole }) => { await server.run("lookAgain"); server.asked.push({ paths: places.map(({ path: place }) => place), gone, ...(whole ? { whole } : {}) }); },
  libraryHolds: async (_token, _account, library) => { await server.run("libraryHolds"); return server.holding.includes(library.remoteId); },
  deleteItem: async (_token, itemId) => {
    server.deleted.push(itemId);
    if (server.onDelete) server.onDelete(itemId);
    else delete server.detailOf[itemId];
    await server.run("deleteItem");
  },
});

const transportFor = (server: FakeServer): MediaServerTransport => ({
  requestJson: async () => { throw new Error("unused"); },
  requestAsset: async () => { throw new Error("unused asset transport"); },
  requestArtwork: async (args) => {
    server.artworkRequests.push(args as unknown as Record<string, unknown>);
    const spec = server.artwork;
    if (!spec) throw new Error("no artwork response is configured");
    return new Response(new Uint8Array(spec.bytes), { status: 200, headers: { "content-type": spec.contentType } });
  },
  requestOriginal: async () => { throw new Error("unused"); },
  noteRateLimit: () => undefined,
  close: async () => undefined,
});

interface FakeCandidates extends LibraryCandidateSource {
  results: LibraryCandidate[];
  calls: Array<{ query: string; kind: string; year: number | undefined; language: string; extraQueries: string[] }>;
  hold?: Promise<void>;
  failure?: Error;
}

const fakeCandidates = (): FakeCandidates => {
  const candidates: FakeCandidates = {
    results: [],
    calls: [],
    searchLibraryCandidates: async (query, kind, year, language, extraQueries = []) => {
      candidates.calls.push({ query, kind, year, language, extraQueries: [...extraQueries] });
      if (candidates.failure) throw candidates.failure;
      await candidates.hold;
      return structuredClone(candidates.results);
    },
    resolveSelected: async (candidate) => candidate.item,
    galleryOf: async () => [],
  };
  return candidates;
};

/** The local libraries as the moves see them: the files, the titles, and a queue run by hand. */
interface LocalSide {
  /** Runs once the records are under their new ids, before the move goes on. */
  carried?: () => Promise<void>;
  files: Array<{ relative: string; size: number }>;
  units: TitleUnit[];
  jobs: Array<{ id: string; operation: LibraryOp }>;
  busy: boolean;
  settled: number;
  dir: string;
  /** Files and folders on the disk, for a job that did not end well, and whether it runs again. */
  onDisk: Set<string>;
  retried: boolean;
  /** Whether the record of a failed rename waits for the next start. */
  renamePending: boolean;
  sleeping?: Promise<void>;
  /** Ends the last job the way the real queue does. */
  finish(results: Array<Partial<OpsResult> & { path: string }>): Promise<void>;
  timers: Array<{ work: () => void; ms: number }>;
  /** Runs the follow-up that waits, after the time it waits for. */
  pass(): Promise<number>;
  again(): MediaServerMoves;
}

interface Harness {
  base: string;
  store: Store;
  stateWrites: number;
  server: FakeServer;
  candidates: FakeCandidates;
  manager: MediaServerManager;
  playbackReports: PlaybackReport[];
  connectionId: string;
  libraryId: string;
  /** Titles somebody plays or copies right now. */
  inUse: Set<string>;
  searchesDropped: number;
  marks: MediaServerMarks;
  timers: Array<{ work: () => void; ms: number }>;
  /** Added to the clock the marks are sent by. */
  later: { ms: number };
  personal: MediaServerPersonal;
  moves: MediaServerMoves;
  local: LocalSide;
  loseAccess(): void;
  close(): Promise<void>;
}

const mount = async (options: {
  remoteMatchTimeoutMs?: number;
  capabilities?: (kind: MediaServerKind) => MediaServerKindCapabilities;
  mosaicComposer?: typeof composeMosaic;
  provider?: MediaServerKind;
} = {}): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-media-servers-"));
  const users = [admin, bob];
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3, addons: [], settings: {}, defaultsInstalled: true,
    users, userData: Object.fromEntries(users.map((user) => [user.id, emptyUserData()])), libraries: [],
  }));
  const keyFile = path.join(dir, "secret.key");
  await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  let stateWrites = 0;
  const store = new Store(dir, dir, {
    writeState: async (file, data) => {
      stateWrites += 1;
      await writeFile(file, data, { mode: 0o600 });
    },
  });
  await store.load();
  const server = new FakeServer();
  const manager = new MediaServerManager(store, new MediaServerSecrets(path.join(dir, "vault"), keyFile), {
    providerFactory: () => provider(server),
    transportFactory: (_kind) => transportFor(server),
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    networkStartIntervalMs: 0,
  });
  await manager.initialize();

  let lost = false;
  const currentUser = (req: express.Request) => {
    const id = req.header("x-user") ?? ADA;
    return store.users().find((user) => user.id === id);
  };
  const ctx: RouteContext = {
    store,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => { if (lost) throw new ResourceError(404, "RESOURCE_NOT_FOUND"); },
    stopContentAccess: async () => undefined,
  };

  const app = express();
  app.use((req, res, next) => {
    const trimmed = req.path.length > 1 && req.path.endsWith("/") ? req.path.slice(0, -1) : req.path;
    if (req.method !== "POST" || trimmed.toLowerCase() !== "/api/media-servers/import") return next();
    return express.json({ limit: "9mb" })(req, res, next);
  });
  app.use(express.json({ limit: "256kb" }));
  app.use("/api", roleMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const user = currentUser(req);
      return user ? { child: Boolean(user.child), catalogue: Boolean(user.catalogue) } : undefined;
    },
  }));
  app.use("/api", restrictedMiddleware({ isOpen: () => false, isInternal: () => false }));
  const resources = new MediaResources();
  const mediaSources = new MediaServerSources(store, manager, resources);
  const remotePersonal = new MediaServerPersonal(store, manager);
  const later = { ms: 0 };
  const timers: Array<{ work: () => void; ms: number }> = [];
  const marks = new MediaServerMarks({
    connections: () => store.mediaConnections(),
    mediaServers: manager,
    unsent: (userId, connection) => remotePersonal.unsent(userId, connection),
    settle: (userId, mark, rows) => remotePersonal.settle(userId, mark, rows),
    authorityOf: (userId) => { const user = store.users().find((candidate) => candidate.id === userId); return user && authority(user); },
    clock: () => Date.now() + later.ms,
    setTimer: (work, ms) => { timers.push({ work, ms }); },
  });
  marks.start();
  const inUse = new Set<string>();
  let searchesDropped = 0;
  const running = new Set<string>();
  const matching = new MediaServerMatching({
    mediaServers: manager,
    inUse: (titles: ServerTitles) => [...titles.itemIds].some((id) => inUse.has(id)),
    moving: (titles) => moves.holds(titles),
    markGone: (titles) => remotePersonal.forgetGoneTitles(titles),
    retitle: (change) => remotePersonal.retitle(change),
    forgetSearches: () => { searchesDropped += 1; },
    poster: (url) => `/api/images/${Buffer.from(url).toString("base64url")}`,
    running,
    sleep: async () => undefined,
  });
  const deletions = new MediaServerDeletions({
    running,
    mediaServers: manager,
    inUse: (titles: ServerTitles) => [...titles.itemIds].some((id) => inUse.has(id)),
    markGone: (titles) => remotePersonal.forgetGoneTitles(titles),
    forgetSearches: () => { searchesDropped += 1; },
    sleep: async () => undefined,
  });
  const moveTimers: LocalSide["timers"] = [];
  let passed = 0;
  const local: LocalSide = {
    files: [], units: [], jobs: [], busy: false, settled: 0, dir, onDisk: new Set(), retried: false, renamePending: false, timers: moveTimers,
    finish: async (results) => {
      const { operation, id } = local.jobs.at(-1)!;
      await moves.finished({ id, results: results.map((result) => ({ ok: true, ...result })) } as OpsState, operation);
    },
    pass: async () => {
      const { work, ms } = moveTimers.pop()!;
      passed += ms;
      work();
      await moves.followUp();
      return ms;
    },
    again: () => createMoves(),
  };
  const createMoves = () => new MediaServerMoves({
    file: path.join(dir, "remote-moves.json"),
    mediaServers: manager,
    connections: () => store.mediaConnections(),
    remoteLibraries: () => store.remoteLibraries(),
    libraries: () => store.libraries(),
    rights: createLibraryRights({ users: () => store.users(), roles: () => store.roles(), libraries: () => store.libraries(), realRootOf: (library) => library.root, caseInsensitive: () => false }),
    localFiles: async () => local.files.map((file) => ({ ...file, modified: "" })),
    localUnits: async () => local.units,
    libraryKey: (value) => value,
    wirePath: (key) => key,
    busy: async () => local.busy ? "busy" : undefined,
    enqueue: async (operation) => { const id = `job-${local.jobs.length + 1}`; local.jobs.push({ id, operation }); return { id }; },
    queued: (moveId) => local.jobs.some(({ operation }) => "remoteMove" in operation && operation.remoteMove === moveId),
    exists: async (key) => local.onDisk.has(key),
    retried: () => local.retried,
    renamePending: () => local.renamePending,
    inUse: (titles) => [...titles.itemIds].some((id) => inUse.has(id)),
    carry: async (titles) => { await remotePersonal.carryMoved(titles); await local.carried?.(); },
    settled: () => { local.settled += 1; },
    administrator: () => { const user = store.users().find(({ role }) => role === "admin"); return user && authority(user); },
    now: () => Date.now() + passed,
    sleep: async () => { await local.sleeping; },
    setTimer: (work, ms) => { moveTimers.push({ work, ms }); },
  });
  const moves = createMoves();
  await moves.start();
  const candidates = fakeCandidates();
  const playbackReports: PlaybackReport[] = [];
  const playbackReporter = {
    report: async (_authority: unknown, _libraryId: string, _itemId: string, report: PlaybackReport) => { playbackReports.push(report); },
  } as unknown as MediaServerPlaybackReporter;
  const ownerOf = (req: express.Request) => ({ userId: currentUser(req)?.id ?? ADA, sid: "routes-sid", expiresAt: Date.now() + 3_600_000 });
  registerMediaServerRoutes(app, {
    ...ctx,
    mediaServers: manager,
    mosaics: new MosaicCache(path.join(tmpdir(), `mos-${randomBytes(6).toString("hex")}`)),
    ...(options.mosaicComposer === undefined ? {} : { mosaicComposer: options.mosaicComposer }),
    mediaSources,
    remotePersonal,
    deletions,
    moves,
    matching,
    playbackReports: playbackReporter,
    ownerOf,
    libraryCandidates: candidates,
    language: () => "cs",
    remoteMatchTimeoutMs: options.remoteMatchTimeoutMs,
    partyRecorder: (req) => ({ record: req.header("x-party") !== "other-records", final: req.header("x-party") === undefined }),
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof retryAfterMs === "number" && retryAfterMs > 0) res.setHeader("retry-after", String(Math.max(1, Math.round(retryAfterMs / 1000))));
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  if (options.provider === "plex") server.libraries[0]!.uuid = "section-1";
  const connection = await manager.createConnection(authority(admin), {
    provider: options.provider ?? "jellyfin", name: "Media", baseUrl: "http://media.example", allowLan: false, allowLoopback: false, username: "reader", password: "pw",
  });
  const library = await manager.attachLibrary(authority(admin), connection.id, { remoteId: "lib-1" });
  await manager.patchLibrary(authority(admin), library.id, { allowedUsers: [BOB] });
  stateWrites = 0;

  return {
    base, store, server, candidates, manager, playbackReports, connectionId: connection.id, libraryId: library.id, inUse, marks, timers, later, personal: remotePersonal, moves, local,
    get searchesDropped() { return searchesDropped; },
    get stateWrites() { return stateWrites; },
    loseAccess: () => { lost = true; },
    close: async () => {
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await manager.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
};

/** A direct manager call outside a request, mirroring what the route builds from a session. */
const authority = (user: UserRecord) => ({ actor: { id: user.id, secret: user.secret }, assertCurrent: () => undefined });

test("the response boundary rechecks a session revoked after the manager resolves", async () => {
  await withHarness(async (harness) => {
    const list = harness.manager.visibleLibraries.bind(harness.manager);
    harness.manager.visibleLibraries = async (...args) => {
      const result = await list(...args);
      harness.loseAccess();
      return result;
    };
    assert.equal((await api(harness.base, "/api/remote-libraries", { user: BOB })).status, 404);
  });
});

test("an administrator demoted after an inventory resolves receives no inventory", async () => {
  await withHarness(async (harness) => {
    const list = harness.manager.listConnections.bind(harness.manager);
    harness.manager.listConnections = async (...args) => {
      const result = await list(...args);
      await harness.store.update((state) => { state.users!.find((user) => user.id === ADA)!.role = "user"; });
      return result;
    };
    assert.equal((await api(harness.base, "/api/media-servers")).status, 403);
  });
});

test("a cached response is refused if its connection is disabled before JSON is sent", async () => {
  await withHarness(async (harness) => {
    const browse = harness.manager.browseItems.bind(harness.manager);
    harness.manager.browseItems = async (...args) => {
      const result = await browse(...args);
      await harness.manager.patchConnection(authority(admin), harness.connectionId, { enabled: false });
      return result;
    };
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items`)).status, 404);
  });
});

test("GET rejects an empty JSON body before upstream work", async () => {
  await withHarness(async (harness) => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(`${harness.base}/api/media-servers/${harness.connectionId}/libraries`, {
        method: "GET", headers: { "content-type": "application/json", "content-length": "2" },
      }, (response) => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
      request.on("error", reject);
      request.end("{}");
    });
    assert.equal(status, 400);
  });
});

const api = (
  base: string,
  pathname: string,
  init: { method?: string; body?: unknown; user?: string; headers?: Record<string, string> } = {},
) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.user ? { "x-user": init.user } : {}),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const withHarness = async (run: (harness: Harness) => Promise<void>, options: Parameters<typeof mount>[0] = {}) => {
  const harness = await mount(options);
  try { await run(harness); }
  finally { await harness.close(); }
};

test("a granted member can list and browse, and the list never carries grants or addresses", async () => {
  await withHarness(async (harness) => {
    const list = await api(harness.base, "/api/remote-libraries", { user: BOB });
    assert.equal(list.status, 200);
    const body = await list.json() as { libraries: Array<Record<string, unknown>> };
    assert.deepEqual(body.libraries.map((library) => library.id), [harness.libraryId]);
    const wire = JSON.stringify(body);
    for (const secret of ["allowedUsers", "secretRef", "media.example", "server-1", "user-1", "token"]) {
      assert.equal(wire.includes(secret), false, `${secret} must not travel`);
    }

    const browse = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items?limit=10`, { user: BOB });
    assert.equal(browse.status, 200);
    const page = await browse.json() as { items: ProviderItem[]; total: number; stale: boolean; capabilities: Record<string, boolean> };
    assert.deepEqual(page.items.map((item) => item.id), ["m1"]);
    assert.equal(page.total, 1);
    assert.equal(page.stale, false);
    assert.equal(page.capabilities.downloadToDevice, false);

    const detail = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`, { user: BOB });
    assert.equal(detail.status, 200);
    assert.equal(((await detail.json()) as { item: ProviderItem }).item.id, "m1");
  });
});

test("an id-less remote series gets a strictly matched catalogue id on item detail", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.series1 = {
      id: "series1",
      name: "Jiste pane ministře",
      originalTitle: "Yes Minister",
      type: "series",
      providerIds: {},
      year: 1980,
    };
    harness.server.ancestorsOf.series1 = ["lib-1"];
    harness.candidates.results = [{
      provider: "cinemeta",
      item: {
        id: "tt0080297",
        type: "series",
        name: "Jistě, pane ministře",
        originalTitle: "Yes Minister",
        releaseInfo: "1980",
        voteCount: 500,
      },
    }];

    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/series1`, { user: BOB });
    assert.equal(response.status, 200);
    const body = await response.json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
    assert.deepEqual(body.item.providerIds, { imdb: "tt0080297" });
    assert.equal(body.item.providerIdsMatched, true);
    assert.deepEqual(harness.candidates.calls, [{
      query: "Jiste pane ministře",
      kind: "series",
      year: 1980,
      language: "cs",
      extraQueries: ["Yes Minister"],
    }]);
  });
});

test("remote detail maps a resolved TMDB-only catalogue identity to providerIds.tmdb", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.movie1 = { id: "movie1", name: "A Film", type: "movie", providerIds: {}, year: 2020 };
    harness.server.ancestorsOf.movie1 = ["lib-1"];
    harness.candidates.results = [{
      provider: "tmdb",
      item: { id: "tmdb:42", type: "movie", name: "A Film", releaseInfo: "2020", voteCount: 500 },
    }];
    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/movie1`, { user: BOB });
    const body = await response.json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
    assert.deepEqual(body.item.providerIds, { tmdb: "42" });
    assert.equal(body.item.providerIdsMatched, true);
  });
});

test("remote detail never matches a music video as a film", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.clip = {
      id: "clip",
      name: "A Music Video",
      type: "movie",
      musicVideo: true,
      providerIds: {},
      year: 2020,
    };
    harness.server.ancestorsOf.clip = ["lib-1"];
    harness.candidates.results = [{
      provider: "cinemeta",
      item: { id: "tt1", type: "movie", name: "A Music Video", releaseInfo: "2020", voteCount: 500 },
    }];

    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/clip`, { user: BOB });
    const body = await response.json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
    assert.deepEqual(body.item.providerIds, {});
    assert.equal(body.item.providerIdsMatched, undefined);
    assert.equal(harness.candidates.calls.length, 0);
  });
});

test("remote detail matching without a year follows the library's strict rules; a year must be exact", async () => {
  await withHarness(async (harness) => {
    // No provider year (an unidentified folder on the media server): judged like a library file
    // without one -- a lone whole-name hit is accepted, the year is not checked.
    harness.server.detailOf.noYear = { id: "noYear", name: "Jiste pane ministře", type: "series", providerIds: {} };
    harness.server.ancestorsOf.noYear = ["lib-1"];
    harness.candidates.results = [{
      provider: "cinemeta",
      item: { id: "tt0080306", type: "series", name: "Jistě, pane ministře", releaseInfo: "1980-1984", voteCount: 9000 },
    }];
    const noYear = await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/noYear`, { user: BOB })).json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
    assert.deepEqual(noYear.item.providerIds, { imdb: "tt0080306" });
    assert.equal(noYear.item.providerIdsMatched, true);
    harness.candidates.calls.length = 0;

    harness.server.detailOf.nearYear = { id: "nearYear", name: "Movie", type: "movie", providerIds: {}, year: 2001 };
    harness.server.ancestorsOf.nearYear = ["lib-1"];
    harness.candidates.results = [{
      provider: "cinemeta",
      item: { id: "tt-near", type: "movie", name: "Movie", releaseInfo: "2002", voteCount: 500 },
    }];
    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/nearYear`, { user: BOB });
    const body = await response.json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
    assert.deepEqual(body.item.providerIds, {});
    assert.equal(body.item.providerIdsMatched, undefined);
  });
});

test("remote detail only searches movie and series items", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.episode1 = { id: "episode1", name: "Pilot", type: "episode", providerIds: {}, year: 2020 };
    harness.server.ancestorsOf.episode1 = ["lib-1"];
    harness.server.detailOf.season1 = { id: "season1", name: "Season 1", type: "season", providerIds: {}, year: 2020 };
    harness.server.ancestorsOf.season1 = ["lib-1"];
    harness.candidates.results = [{
      provider: "cinemeta",
      item: { id: "tt1", type: "movie", name: "Pilot", releaseInfo: "2020", voteCount: 500 },
    }];
    for (const itemId of ["episode1", "season1"]) {
      const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/${itemId}`, { user: BOB });
      const body = await response.json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
      assert.deepEqual(body.item.providerIds, {});
      assert.equal(body.item.providerIdsMatched, undefined);
    }
    assert.equal(harness.candidates.calls.length, 0);
  });
});

test("remote detail matching keeps a film and a series of the same name apart", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.show = { id: "show", name: "Shared Name", type: "series", providerIds: {} };
    harness.server.ancestorsOf.show = ["lib-1"];
    harness.server.detailOf.film = { id: "film", name: "Shared Name", type: "movie", providerIds: {} };
    harness.server.ancestorsOf.film = ["lib-1"];
    harness.candidates.results = [{
      provider: "cinemeta",
      item: { id: "tt1001", type: "movie", name: "Shared Name", voteCount: 500 },
    }];

    const show = await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/show`, { user: BOB })).json() as { item: ProviderItem };
    assert.deepEqual(show.item.providerIds, {});
    assert.equal(harness.candidates.calls[0]!.kind, "series");

    const film = await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/film`, { user: BOB })).json() as { item: ProviderItem };
    assert.equal(film.item.providerIds.imdb, "tt1001");
    assert.equal(harness.candidates.calls[1]!.kind, "movie");
  });
});

test("remote detail refuses an inaccessible library before searching", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.series1 = { id: "series1", name: "Jiste pane ministře", type: "series", providerIds: {} };
    harness.server.ancestorsOf.series1 = ["lib-1"];
    await harness.manager.patchLibrary(authority(admin), harness.libraryId, { allowedUsers: [] });
    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/series1`, { user: BOB });
    assert.equal(response.status, 404);
    assert.equal(harness.candidates.calls.length, 0);
  });
});

test("a name year without a provider year searches and scores like a library file", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.doctor = { id: "doctor", name: "Doctor Who (2005)", type: "movie", providerIds: {} };
    harness.server.ancestorsOf.doctor = ["lib-1"];
    harness.candidates.results = [{
      provider: "cinemeta",
      item: { id: "tt2006", type: "movie", name: "Doctor Who", releaseInfo: "2006", voteCount: 500 },
    }];
    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/doctor`, { user: BOB });
    const body = await response.json() as { item: ProviderItem };
    assert.equal(body.item.providerIds.imdb, "tt2006");
    assert.equal(harness.candidates.calls[0]!.year, 2005);
  });
});

test("remote detail matching refuses close namesakes", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.series1 = { id: "series1", name: "Jiste pane ministře", type: "series", providerIds: {}, year: 1980 };
    harness.server.ancestorsOf.series1 = ["lib-1"];
    harness.candidates.results = [
      { provider: "cinemeta", item: { id: "tt1", type: "series", name: "Jistě, pane ministře", releaseInfo: "1980" } },
      { provider: "cinemeta", item: { id: "tt2", type: "series", name: "Jistě pane ministře", releaseInfo: "1980" } },
    ];
    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/series1`, { user: BOB });
    const body = await response.json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
    assert.deepEqual(body.item.providerIds, {});
    assert.equal(body.item.providerIdsMatched, undefined);
  });
});

test("remote detail leaves provider ids untouched and does not search", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.series1 = {
      id: "series1",
      name: "Jiste pane ministře",
      type: "series",
      providerIds: { tmdb: "42" },
      year: 1980,
    };
    harness.server.ancestorsOf.series1 = ["lib-1"];
    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/series1`, { user: BOB });
    const body = await response.json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
    assert.deepEqual(body.item.providerIds, { tmdb: "42" });
    assert.equal(body.item.providerIdsMatched, undefined);
    assert.equal(harness.candidates.calls.length, 0);
  });
});

test("remote detail matching caches a settled answer per library and item", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.series1 = {
      id: "series1",
      name: "Jiste pane ministře",
      type: "series",
      providerIds: {},
      year: 1980,
    };
    harness.server.ancestorsOf.series1 = ["lib-1"];
    harness.candidates.results = [{
      provider: "cinemeta",
      item: { id: "tt0080297", type: "series", name: "Jistě, pane ministře", releaseInfo: "1980", voteCount: 500 },
    }];
    const path = `/api/remote-libraries/${harness.libraryId}/items/series1`;
    for (let index = 0; index < 2; index += 1) {
      const response = await api(harness.base, path, { user: BOB });
      const body = await response.json() as { item: ProviderItem };
      assert.equal(body.item.providerIds.imdb, "tt0080297");
    }
    assert.equal(harness.candidates.calls.length, 1);
  });
});

test("remote detail answers before a slow match finishes and reuses that result later", async () => {
  await withHarness(async (harness) => {
    harness.server.detailOf.series1 = {
      id: "series1",
      name: "Jiste pane ministře",
      type: "series",
      providerIds: {},
      year: 1980,
    };
    harness.server.ancestorsOf.series1 = ["lib-1"];
    let release!: () => void;
    harness.candidates.hold = new Promise<void>((resolve) => { release = resolve; });
    harness.candidates.results = [{
      provider: "cinemeta",
      item: { id: "tt0080297", type: "series", name: "Jistě, pane ministře", releaseInfo: "1980", voteCount: 500 },
    }];
    const path = `/api/remote-libraries/${harness.libraryId}/items/series1`;
    const pending = api(harness.base, path, { user: BOB });
    const bounded = new Promise<Response>((_, reject) => setTimeout(() => reject(new Error("the detail waited past its match timeout")), 500));
    const response = await Promise.race([pending, bounded]);
    const body = await response.json() as { item: ProviderItem & { providerIdsMatched?: boolean } };
    assert.deepEqual(body.item.providerIds, {});
    assert.equal(body.item.providerIdsMatched, undefined);

    release();
    harness.candidates.hold = undefined;
    const cached = await api(harness.base, path, { user: BOB });
    const matched = await cached.json() as { item: ProviderItem };
    assert.equal(matched.item.providerIds.imdb, "tt0080297");
    assert.equal(harness.candidates.calls.length, 1, "the background result filled the cache");
  }, { remoteMatchTimeoutMs: 25 });
});

test("GET /api/remote-libraries/:id/streams attaches languages and every admitting rules verdict", async () => {
  await withHarness(async (harness) => {
    harness.server.items["lib-1"] = [{ ...movie("m1", "Alien"), providerIds: { imdb: "tt1" } }];
    harness.server.detailOf.m1 = { ...movie("m1", "Alien"), providerIds: { imdb: "tt1" } };
    harness.server.versionsOf.m1 = [{
      id: "v1",
      name: "Alien 1080p",
      size: 8_000_000_000,
      videoWidth: 1920,
      videoHeight: 1080,
      videoCodec: "hevc",
      videoRange: "dolbyVision",
      audioLanguages: ["cs"],
      embeddedSubtitleLanguages: ["cs"],
    }];

    const response = await api(
      harness.base,
      `/api/remote-libraries/${harness.libraryId}/streams/movie/tt1`,
      { user: BOB },
    );
    assert.equal(response.status, 200);
    const body = await response.json() as {
      streams: Array<{
        videoFacts?: { heightPixels?: number; codec?: string; range?: string };
        rules?: Record<string, { profileId: string; status: string; reasons: string[]; rank: number[] }>;
      }>;
    };
    assert.deepEqual(body.streams[0]!.videoFacts, {
      heightPixels: 1080,
      codec: "hevc",
      range: "dolbyVision",
    });
    const rules = body.streams[0]!.rules!;
    assert.equal(rules[SOURCE_PROFILE_IDS.balanced]!.status, "meets");
    assert.deepEqual(rules[SOURCE_PROFILE_IDS.balanced]!.reasons, []);
    assert.ok(rules[SOURCE_PROFILE_IDS.balanced]!.rank.length > 1);
    assert.ok(rules[SOURCE_PROFILE_IDS.best]!.profileId);
    assert.deepEqual((body.streams[0] as typeof body.streams[0] & { audioLanguages?: string[] }).audioLanguages, ["cs"]);
    assert.deepEqual((body.streams[0] as typeof body.streams[0] & { subtitleLanguages?: string[] }).subtitleLanguages, ["cs"]);

    await harness.store.update((state) => {
      state.sourceProfiles = [];
      state.userData![BOB]!.prefs.defaultRulesProfileId = "deleted-rules-profile";
    });
    const noDefault = await api(
      harness.base,
      `/api/remote-libraries/${harness.libraryId}/streams/movie/tt1`,
      { user: BOB },
    );
    const omitted = await noDefault.json() as { streams: Array<Record<string, unknown>> };
    assert.equal("rules" in omitted.streams[0]!, false);
  });
});

test("GET /api/remote-libraries/:id/items/:itemId/sources attaches every rules verdict", async () => {
  await withHarness(async (harness) => {
    harness.server.items["lib-1"] = [{ ...movie("m1", "Alien"), providerIds: { imdb: "tt1" } }];
    harness.server.detailOf.m1 = { ...movie("m1", "Alien"), providerIds: { imdb: "tt1" } };
    harness.server.versionsOf.m1 = [
      { id: "360p", name: "Alien 360p", videoWidth: 640, videoHeight: 360, audioLanguages: ["cs"] },
      { id: "1080p", name: "Alien 1080p", videoWidth: 1920, videoHeight: 1080, audioLanguages: ["cs"] },
    ];
    const profileIds = harness.store.sourceProfiles()
      .filter((profile) => profile.template === "rules")
      .map((profile) => profile.id)
      .sort();

    const response = await api(
      harness.base,
      `/api/remote-libraries/${harness.libraryId}/items/m1/sources`,
      { user: BOB },
    );
    const body = await response.json() as {
      streams: Array<{
        remoteItem: { mediaSourceId: string };
        videoFacts?: { heightPixels?: number };
        rules?: Record<string, { profileId: string; status: string; reasons: string[]; rank: number[] }>;
      }>;
    };
    assert.equal(response.status, 200);
    for (const stream of body.streams) {
      assert.deepEqual(Object.keys(stream.rules ?? {}).sort(), profileIds);
    }
    const low = body.streams.find((stream) => stream.remoteItem.mediaSourceId === "360p")!.rules![SOURCE_PROFILE_IDS.balanced]!;
    assert.deepEqual(
      body.streams.find((stream) => stream.remoteItem.mediaSourceId === "360p")!.videoFacts,
      { heightPixels: 360 },
    );
    assert.equal(low.status, "breaks");
    assert.deepEqual(low.reasons, ["resolutionLow"]);
  });
});

for (const [listing, path] of [
  ["item sources", (libraryId: string) => `/api/remote-libraries/${libraryId}/items/m1/sources`],
  ["catalogue streams", (libraryId: string) => `/api/remote-libraries/${libraryId}/streams/movie/tt1`],
] as const) test(`the remote ${listing} listing reports x-network from the resolved client address`, async (t) => {
  const previous = installedClientAddressConfig();
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(previous));

  await withHarness(async (harness) => {
    const pathname = path(harness.libraryId);
    const home = await api(harness.base, pathname, {
      user: BOB,
      headers: { "x-forwarded-for": "192.168.1.20" },
    });
    assert.equal(home.status, 200);
    assert.equal(home.headers.get("x-network"), "home");
    await home.json();

    const away = await api(harness.base, pathname, {
      user: BOB,
      headers: { "x-forwarded-for": "203.0.113.20" },
    });
    assert.equal(away.status, 200);
    assert.equal(away.headers.get("x-network"), "away");
    await away.json();
  });
});

test("an item-sources rank has the matched route's layout for every rules profile", async () => {
  await withHarness(async (harness) => {
    harness.server.items["lib-1"] = [{ ...movie("m1", "Alien"), providerIds: { imdb: "tt1" } }];
    harness.server.detailOf.m1 = { ...movie("m1", "Alien"), providerIds: { imdb: "tt1" } };
    harness.server.versionsOf.m1 = [
      { id: "360p", name: "Alien 360p", videoWidth: 640, videoHeight: 360, audioLanguages: ["cs"] },
      { id: "1080p", name: "Alien 1080p", videoWidth: 1920, videoHeight: 1080, audioLanguages: ["cs"] },
    ];

    const itemResponse = await api(
      harness.base,
      `/api/remote-libraries/${harness.libraryId}/items/m1/sources`,
      { user: BOB },
    );
    const matchedResponse = await api(
      harness.base,
      `/api/remote-libraries/${harness.libraryId}/streams/movie/tt1`,
      { user: BOB },
    );
    const itemBody = await itemResponse.json() as {
      streams: Array<{ remoteItem: { mediaSourceId: string }; rules?: Record<string, { rank: number[] }> }>;
    };
    const matchedBody = await matchedResponse.json() as {
      streams: Array<{ remoteItem: { mediaSourceId: string }; rules?: Record<string, { rank: number[] }> }>;
    };
    const matchedByVersion = new Map(matchedBody.streams.map((stream) => [stream.remoteItem.mediaSourceId, stream]));
    for (const stream of itemBody.streams) {
      const matched = matchedByVersion.get(stream.remoteItem.mediaSourceId)!;
      for (const profileId of Object.keys(matched.rules ?? {})) {
        assert.equal(
          stream.rules?.[profileId]?.rank.length,
          matched.rules?.[profileId]?.rank.length,
          `${stream.remoteItem.mediaSourceId} has ${profileId}'s rank layout`,
        );
      }
    }
  });
});

test("a granted member browses and previews natively, and only GET reaches those paths", async () => {
  await withHarness(async (harness) => {
    harness.server.libraries[0]!.primaryImageTag = "root-tag";
    harness.server.directories["lib-1"] = [movie("m1", "Alien")];
    const browse = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/browse?mode=folders`, { user: BOB });
    assert.equal(browse.status, 200);
    const page = await browse.json() as { items: ProviderItem[]; total: number; stale: boolean };
    assert.deepEqual(page.items.map((item) => item.id), ["m1"]);
    assert.equal(page.total, 1);
    assert.equal(page.stale, false);

    const preview = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/preview`, { user: BOB });
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), { posters: [`/api/remote-libraries/${harness.libraryId}/artwork/Primary?c=2&tag=root-tag`] });

    const children = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/preview?artwork=children`, { user: BOB });
    assert.equal(children.status, 200);
    assert.deepEqual(await children.json(), { posters: [] });
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/preview?artwork=recursive`, { user: BOB })).status, 400);

    // A write at the same path is not on the member allow-list: the role gate refuses it.
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/browse`, { method: "POST", user: BOB, body: {} })).status, 403);
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/preview`, { method: "PATCH", user: BOB, body: {} })).status, 403);

    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/browse?mode=grid`, { user: BOB })).status, 400);
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/preview?nope=1`, { user: BOB })).status, 400);
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/browse`, { user: BOB })).status, 200);
  });
});

const seedMosaic = (harness: Harness): void => {
  harness.server.directories["lib-1"] = [
    { ...movie("m1", "Alien"), hasPrimaryImage: true, primaryImageTag: "p1" },
    { ...movie("m2", "Aliens"), hasPrimaryImage: true, primaryImageTag: "p2" },
  ];
  harness.server.artwork = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), contentType: "image/jpeg" };
};

test("remote artwork and mosaics revalidate their cache generation and grant", async () => {
  await withHarness(async (harness) => {
    harness.server.libraries[0]!.primaryImageTag = "root-tag";
    harness.server.artwork = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), contentType: "image/jpeg" };
    const artworkPath = `/api/remote-libraries/${harness.libraryId}/artwork/Primary?c=2`;
    const artwork = await api(harness.base, artworkPath, { user: BOB });
    const artworkEtag = artwork.headers.get("etag");
    assert.equal(artwork.status, 200);
    assert.equal(artwork.headers.get("cache-control"), "private, no-cache");
    assert.ok(artworkEtag);
    await artwork.arrayBuffer();
    const artworkNotModified = await api(harness.base, artworkPath, {
      user: BOB, headers: { "if-none-match": artworkEtag! },
    });
    assert.equal(artworkNotModified.status, 304);
    assert.equal(artworkNotModified.headers.get("cache-control"), "private, no-cache");

    seedMosaic(harness);
    const preview = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/preview?artwork=children`, { user: BOB });
    const { mosaic } = await preview.json() as { mosaic: string };
    assert.match(mosaic, new RegExp(`^/api/remote-libraries/${harness.libraryId}/mosaic\\?c=2&v=`));
    const mosaicPath = `${new URL(mosaic, harness.base).pathname}${new URL(mosaic, harness.base).search}`;
    const first = await api(harness.base, mosaicPath, { user: BOB });
    const etag = first.headers.get("etag");
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get("cache-control"), "private, no-cache");
    assert.ok(etag);
    await first.arrayBuffer();

    const oldUrl = new URL(mosaic, harness.base);
    oldUrl.searchParams.delete("c");
    const old = await api(harness.base, `${oldUrl.pathname}${oldUrl.search}`, { user: BOB });
    assert.equal(old.status, 200, "an old address still works");
    assert.equal(old.headers.get("cache-control"), "private, no-cache");
    await old.arrayBuffer();

    const notModified = await api(harness.base, mosaicPath, {
      user: BOB, headers: { "if-none-match": etag! },
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get("cache-control"), "private, no-cache");
    assert.equal((await api(harness.base, `${mosaicPath.replace("c=2", "c=3")}`, { user: BOB })).status, 400);

    harness.loseAccess();
    const revokedArtwork = await api(harness.base, artworkPath, {
      user: BOB, headers: { "if-none-match": artworkEtag! },
    });
    assert.equal(revokedArtwork.status, 404, "a revoked artwork grant cannot reach its 304");
    const revokedMosaic = await api(harness.base, mosaicPath, {
      user: BOB, headers: { "if-none-match": etag! },
    });
    assert.equal(revokedMosaic.status, 404, "a revoked mosaic grant cannot reach its 304");
  }, {
    mosaicComposer: async () => Buffer.from("mosaic-bytes"),
  });
});

test("a grant revoked while mosaic composition is queued yields no image bytes", async () => {
  const entered = (() => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  })();
  const release = (() => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  })();
  await withHarness(async (harness) => {
    seedMosaic(harness);
    const pending = api(harness.base, `/api/remote-libraries/${harness.libraryId}/mosaic?c=2`, { user: BOB });
    await entered.promise;
    harness.loseAccess();
    release.resolve();
    const response = await pending;
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("content-type")?.startsWith("image/"), false);
    assert.equal((await response.text()).includes("mosaic-bytes"), false);
  }, {
    mosaicComposer: async () => {
      entered.resolve();
      await release.promise;
      return Buffer.from("mosaic-bytes");
    },
  });
});

test("the artwork route forwards only the two fixed sizes and refuses anything else", async () => {
  await withHarness(async (harness) => {
    harness.server.artwork = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), contentType: "image/jpeg" };
    const path = `/api/remote-libraries/${harness.libraryId}/items/m1/artwork/Primary`;

    const plain = await api(harness.base, path, { user: BOB });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get("content-length"), "4", "a poster carries its length so Safari can store it");
    assert.equal(plain.headers.get("cache-control"), "private, no-cache");
    assert.equal(plain.headers.get("x-image-from"), null, "the copy the bytes came from stays off the response");
    assert.deepEqual([...Buffer.from(await plain.arrayBuffer())], [0xff, 0xd8, 0xff, 0xe0]);
    assert.deepEqual(harness.server.artworkRequests.at(-1), { target: { kind: "item", id: "m1" }, imageType: "Primary" }, "a plain poster keeps the tile request");

    const detail = await api(harness.base, `${path}?size=detail`, { user: BOB });
    assert.equal(detail.status, 200);
    assert.equal(detail.headers.get("content-length"), "4");
    await detail.arrayBuffer();
    assert.deepEqual(harness.server.artworkRequests.at(-1), { target: { kind: "item", id: "m1" }, imageType: "Primary", size: "detail" }, "an accepted size reaches the transport");

    const tile = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/artwork/Backdrop?c=2&tag=t1&size=tile`, { user: BOB });
    assert.equal(tile.status, 200);
    assert.equal(tile.headers.get("content-length"), "4");
    await tile.arrayBuffer();
    assert.deepEqual(harness.server.artworkRequests.at(-1), { target: { kind: "item", id: "m1" }, imageType: "Backdrop", size: "tile" }, "the caller's tag never replaces a missing proof tag");

    assert.equal((await api(harness.base, `${path}?nope=1`, { user: BOB })).status, 400, "an unknown query field is refused");
    assert.equal((await api(harness.base, `${path}?size=wide`, { user: BOB })).status, 400, "an unknown size value is refused");
    assert.equal((await api(harness.base, `${path}?size=1920`, { user: BOB })).status, 400, "an arbitrary width is refused");
    assert.equal((await api(harness.base, `${path}?size=detail&size=wide`, { user: BOB })).status, 400, "a repeated size is refused");
    assert.equal((await api(harness.base, `${path}?tag=bad%20tag`, { user: BOB })).status, 400, "a malformed tag is still refused");
    assert.equal((await api(harness.base, `${path}?c=3`, { user: BOB })).status, 400, "another cache generation is refused");
    assert.equal(harness.server.artworkRequests.length, 3, "only the three accepted requests reached the transport");
  });
});

test("a member reads library artwork through the library route with a library proof", async () => {
  await withHarness(async (harness) => {
    harness.server.libraries[0]!.primaryImageTag = "root-tag";
    harness.server.artwork = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), contentType: "image/jpeg" };

    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/artwork/Primary`, { user: BOB });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    assert.deepEqual(harness.server.artworkRequests.at(-1), {
      target: { kind: "library", id: "lib-1" },
      imageType: "Primary",
      tag: "root-tag",
    });
    assert.equal(harness.server.calls.includes("detail"), false);
    assert.equal(harness.server.calls.includes("ancestors"), false);
  });
});

test("without distinct library ids the item route proves an item while the library route uses the view", async () => {
  await withHarness(async (harness) => {
    harness.server.libraries[0]!.primaryImageTag = "root-tag";
    harness.server.detailOf["lib-1"] = {
      id: "lib-1",
      name: "Item 7",
      type: "folder",
      providerIds: {},
      primaryImageTag: "item-tag",
    };
    harness.server.ancestorsOf["lib-1"] = ["lib-1"];
    harness.server.artwork = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), contentType: "image/jpeg" };

    const item = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/lib-1/artwork/Primary`, { user: BOB });
    assert.equal(item.status, 200);
    await item.arrayBuffer();
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1);
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1);
    assert.deepEqual(harness.server.artworkRequests.at(-1), {
      target: { kind: "item", id: "lib-1" },
      imageType: "Primary",
      tag: "item-tag",
    });

    const library = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/artwork/Primary`, { user: BOB });
    assert.equal(library.status, 200);
    await library.arrayBuffer();
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1, "the library proof does not read an item detail");
    assert.equal(harness.server.calls.filter((call) => call === "ancestors").length, 1, "the library proof does not read item ancestors");
    assert.deepEqual(harness.server.artworkRequests.at(-1), {
      target: { kind: "library", id: "lib-1" },
      imageType: "Primary",
      tag: "root-tag",
    });
  }, {
    capabilities: () => ({ browseModes: ["folders", "titles"], sorts: ["name", "added", "size"], distinctLibraryIds: false, namespacedItemIds: false, ready: true, upstreamSignOut: true, freshGuardFacts: false }),
  });
});

test("administration is administrator-only and the member list refuses an ungranted account", async () => {
  await withHarness(async (harness) => {
    assert.equal((await api(harness.base, "/api/media-servers", { user: BOB })).status, 403);
    assert.equal((await api(harness.base, "/api/media-servers", { method: "POST", user: BOB, body: {} })).status, 403);
    assert.equal((await api(harness.base, `/api/media-servers/${harness.connectionId}`, { method: "DELETE", user: BOB })).status, 403);
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}`, { method: "PATCH", user: BOB, body: { name: "x" } })).status, 403);

    const adminList = await api(harness.base, "/api/media-servers");
    assert.equal(adminList.status, 200);
    const adminBody = await adminList.json() as { connections: Array<{ id: string; status: string; baseUrl: string }>; keyConfigured: boolean };
    assert.equal(adminBody.keyConfigured, true);
    assert.equal(adminBody.connections[0]!.status, "unavailable", "a grant edit invalidated the derived status");
    assert.equal(adminBody.connections[0]!.baseUrl, "http://media.example");
    const discovery = await api(harness.base, `/api/media-servers/${harness.connectionId}/libraries`);
    assert.equal(discovery.status, 200);
    const refreshed = await (await api(harness.base, "/api/media-servers")).json() as { connections: Array<{ status: string }> };
    assert.equal(refreshed.connections[0]!.status, "available", "a live verified operation restores the status");

    await harness.manager.patchLibrary(authority(admin), harness.libraryId, { allowedUsers: [] });
    assert.equal((await api(harness.base, "/api/remote-libraries", { user: BOB })).status, 200);
    const empty = await (await api(harness.base, "/api/remote-libraries", { user: BOB })).json() as { libraries: unknown[] };
    assert.deepEqual(empty.libraries, []);
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items`, { user: BOB })).status, 404, "the same 404 as a missing library");
    assert.equal((await api(harness.base, `/api/remote-libraries/rlib_00000000000000000000000000000009/items`, { user: BOB })).status, 404);
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`, { user: BOB })).status, 404);
  });
});

test("Plex sign-in administration routes are administrator-only, bodyless when polled and uncached", async () => {
  await withHarness(async (harness) => {
    for (const [method, path] of [
      ["POST", "/api/media-servers/plex/pins"],
      ["GET", `/api/media-servers/plex/pins/${"a".repeat(43)}`],
      ["POST", "/api/media-servers"],
    ] as const) {
      const body = method === "POST" ? { purpose: "create", provider: "plex" } : undefined;
      const denied = await api(harness.base, path, { method, user: BOB, ...(body === undefined ? {} : { body }) });
      assert.equal(denied.status, 403, `${method} ${path}`);
    }
    const polled = await api(harness.base, `/api/media-servers/plex/pins/${"a".repeat(43)}`);
    assert.notEqual(polled.status, 415);
    assert.equal(polled.headers.get("cache-control"), "no-store");
  });
});

test("malformed query and body are refused before any network call", async () => {
  await withHarness(async (harness) => {
    for (const query of ["?limit=0", "?limit=201", "?limit=abc", "?unknown=1", "?type=book", `?cursor=${"x".repeat(9000)}`]) {
      const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items${query}`);
      assert.equal(response.status, 400, query);
      assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest", query);
    }
    const badBody = await api(harness.base, `/api/remote-libraries/${harness.libraryId}`, { method: "PATCH", body: { root: "/data" } });
    assert.equal(badBody.status, 400);
    assert.equal((await badBody.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  });
});

test("a GET with an unknown query key is refused before any network call", async () => {
  await withHarness(async (harness) => {
    const cases: Array<[string, RequestInit]> = [
      ["/api/media-servers?x=1", {}],
      ["/api/media-servers/export?x=1", {}],
      [`/api/media-servers/${harness.connectionId}/libraries?x=1`, {}],
      [`/api/remote-libraries?x=1`, { headers: { "x-user": BOB } }],
      [`/api/remote-libraries/${harness.libraryId}/items/m1?x=1`, { headers: { "x-user": BOB } }],
    ];
    for (const [path, init] of cases) {
      const response = await fetch(`${harness.base}${path}`, init as RequestInit);
      assert.equal(response.status, 400, path);
      assert.equal(((await response.json()) as { messageKey?: string }).messageKey, "err.invalidRequest", path);
    }
    assert.equal((await api(harness.base, "/api/media-servers/export")).status, 200, "a clean GET still works");
  });
});

test("the admin and member routes keep their guards under the casing and slash Express routes on", async () => {
  await withHarness(async (harness) => {
    assert.equal((await api(harness.base, "/api/Media-Servers/")).status, 200);
    assert.equal((await api(harness.base, "/api/remote-libraries/", { user: BOB })).status, 403, "a member still cannot reach an admin path by casing");
    assert.equal((await api(harness.base, "/api/media-servers-extra")).status, 404, "a near miss is not a route");
  });
});

test("restricted mode denies the admin media-server reads whatever the casing or slash", async (t) => {
  const previous = process.env.RESTRICTED_MODE;
  process.env.RESTRICTED_MODE = "1";
  t.after(() => { if (previous === undefined) delete process.env.RESTRICTED_MODE; else process.env.RESTRICTED_MODE = previous; });
  await withHarness(async (harness) => {
    for (const path of ["/api/media-servers", "/api/Media-Servers/", "/api/media-servers/export", "/api/MEDIA-SERVERS/EXPORT/", `/api/media-servers/${harness.connectionId}/libraries/`, `/api/media-servers/plex/pins/${"a".repeat(43)}`]) {
      const response = await api(harness.base, path);
      assert.equal(response.status, 403, path);
      assert.equal(((await response.json()) as { messageKey?: string }).messageKey, "err.restricted", path);
    }
    assert.equal((await api(harness.base, "/api/media-servers-extra")).status, 404, "the deny rule did not widen to a prefix");
    assert.equal((await api(harness.base, "/api/remote-libraries", { user: BOB })).status, 200, "member metadata stays readable");
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items`, { user: BOB })).status, 200);
  });
});

test("every internal failure maps to a fixed status and key, and its internal text never escapes", async () => {
  await withHarness(async (harness) => {
    const sentinel = "SENTINEL-INTERNAL-DETAIL";
    const cases: Array<[MediaServerError, number, string]> = [
      [new MediaServerError("invalid-input", sentinel), 400, "err.invalidRequest"],
      [new MediaServerError("not-found", sentinel), 404, "err.libraryNotFound"],
      [new MediaServerError("forbidden", sentinel), 404, "err.libraryNotFound"],
      [new MediaServerError("busy", sentinel), 429, "err.mediaServerBusy"],
      [new MediaServerError("rate-limited", sentinel, 429, 5_000), 429, "err.mediaServerBusy"],
      [new MediaServerError("timeout", sentinel), 502, "err.mediaServerUnavailable"],
      [new MediaServerError("unavailable", sentinel), 502, "err.mediaServerUnavailable"],
      [new MediaServerError("invalid-response", sentinel), 502, "err.mediaServerUnavailable"],
      [new MediaServerError("response-too-large", sentinel), 502, "err.mediaServerUnavailable"],
      [new MediaServerError("unsafe-address", sentinel), 502, "err.mediaServerUnavailable"],
      [new MediaServerError("closed", sentinel), 503, "err.mediaServerUnavailable"],
      [new MediaServerError("cancelled", sentinel), 503, "err.mediaServerUnavailable"],
      [new MediaServerError("authentication-required", sentinel, 401), 502, "err.mediaServerLogin"],
      [new MediaServerError("secret-key-unavailable", sentinel), 503, "err.mediaServerKey"],
      [new MediaServerError("secret-unavailable", sentinel), 503, "err.mediaServerKey"],
      [new MediaServerError("stale-generation", sentinel), 409, "err.mediaServerStale"],
      [new MediaServerError("identity-changed", sentinel), 409, "err.mediaServerIdentity"],
      [new MediaServerError("unsupported-policy", sentinel), 403, "err.mediaServerRestricted"],
      [new MediaServerError("unsupported-policy", "The Plex Media Server is too old."), 403, "err.mediaServerTooOld"],
      [new MediaServerError("unsupported-policy", "The Plex server lets this address in without sign-in."), 403, "err.mediaServerOpenAccess"],
      [new MediaServerError("invalid-input", "The Plex sign-in code expired. Start again."), 410, "err.plexSignInExpired"],
      [new MediaServerError("unsupported-policy", "Sign in with the account that owns the server."), 403, "err.plexNotOwner"],
      [new MediaServerError("playback-not-allowed", sentinel), 403, "err.mediaServerPlaybackNotAllowed"],
      [new MediaServerError("no-compatible-stream", sentinel), 422, "err.mediaServerNoCompatibleStream"],
      [new MediaServerError("bitrate-limit", sentinel), 403, "err.mediaServerBitrateLimit"],
      // An unknown code falls through to the safe default rather than leaking a raw status.
      [new MediaServerError("mystery" as MediaServerError["code"], sentinel), 502, "err.mediaServerUnavailable"],
    ];
    for (const [error, status, key] of cases) {
      harness.server.errors.detail = error;
      const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`);
      assert.equal(response.status, status, `${error.code} status`);
      const body = await response.text();
      assert.equal((JSON.parse(body) as { messageKey?: string }).messageKey, key, `${error.code} key`);
      assert.equal(body.includes(sentinel), false, `${error.code} must not forward the internal text`);
      assert.equal(body.includes("token"), false, "no token leaks through an error");
      if (error.code === "authentication-required") {
        await harness.manager.reauthenticate(authority(admin), harness.connectionId, { username: "reader", password: "pw" });
      }
    }
    delete harness.server.errors.detail;
  });
});

test("adding a server names a bad address, an address that is not allowed and a wrong password", async () => {
  await withHarness(async (harness) => {
    const input = { provider: "jellyfin", name: "Second", baseUrl: "http://media.example", allowLan: false, allowLoopback: false, username: "reader", password: "pw" };
    const send = async (path: string, body: unknown) => {
      const response = await api(harness.base, path, { method: "POST", body });
      return [response.status, (await response.json() as { messageKey?: string }).messageKey];
    };
    assert.deepEqual(await send("/api/media-servers", { ...input, baseUrl: "media.example" }), [400, "err.mediaServerUrlInvalid"]);
    assert.deepEqual(await send("/api/media-servers", { ...input, username: 5 }), [400, "err.invalidRequest"]);
    harness.server.errors.login = new MediaServerError("unsafe-address", "detail");
    assert.deepEqual(await send("/api/media-servers", input), [400, "err.mediaServerAddressNotAllowed"]);
    for (const code of ["not-found", "invalid-response", "unavailable", "timeout"] as const) {
      harness.server.errors.login = new MediaServerError(code, "detail");
      assert.deepEqual(await send("/api/media-servers", input), [502, "err.mediaServerNotThere"], code);
    }
    harness.server.errors.login = new MediaServerError("unavailable", "detail", 503);
    assert.notEqual((await send("/api/media-servers", input))[1], "err.mediaServerNotThere");
    harness.server.errors.login = new MediaServerError("authentication-required", "detail", 401);
    assert.deepEqual(await send("/api/media-servers", input), [400, "err.badCredentials"]);
    assert.deepEqual(
      await send(`/api/media-servers/${harness.connectionId}/reauthenticate`, { username: "reader", password: "no" }),
      [400, "err.badCredentials"],
    );
  });
});

test("a rate-limited failure carries a bounded Retry-After", async () => {
  await withHarness(async (harness) => {
    harness.server.errors.detail = new MediaServerError("rate-limited", "slow", 429, 120_000);
    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "120");
    for (const bogus of [Number.POSITIVE_INFINITY, Number.NaN, -1]) {
      harness.server.errors.detail = new MediaServerError("busy", "busy", 429, bogus);
      const odd = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`);
      assert.equal(odd.status, 429);
      assert.equal(odd.headers.get("retry-after"), null, `a non-finite wait of ${bogus} sets no header`);
    }
  });
});

test("an upstream 401 is not misrepresented as a local session 401", async () => {
  await withHarness(async (harness) => {
    harness.server.errors.user = new MediaServerError("authentication-required", "unauthenticated", 401);
    const response = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items`);
    assert.equal(response.status, 502);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.mediaServerLogin");
  });
});

test("a session revoked mid-flight stops the answer after the awaited work", async () => {
  await withHarness(async (harness) => {
    const held = (() => { let release!: () => void; const wait = new Promise<void>((resolve) => { release = resolve; }); return { wait, release }; })();
    const entered = (() => { let signal!: () => void; const promise = new Promise<void>((resolve) => { signal = resolve; }); return { promise, signal }; })();
    harness.server.nudge = { op: "directory", wait: held.wait, entered: entered.signal };
    const browsing = api(harness.base, `/api/remote-libraries/${harness.libraryId}/items`);
    await entered.promise;
    harness.loseAccess();
    held.release();
    const response = await browsing;
    assert.equal(response.status, 404, "the late refusal answers the request rather than publishing");
  });
});

test("the dedicated import parser accepts a body larger than the ordinary limit", async () => {
  await withHarness(async (harness) => {
    const oversized = JSON.stringify({ version: 1, connections: [], libraries: [], pad: "x".repeat(300_000) });
    assert.ok(oversized.length > 256 * 1024);
    const response = await fetch(`${harness.base}/api/media-servers/import`, { method: "POST", headers: { "content-type": "application/json" }, body: oversized });
    assert.notEqual(response.status, 413, "the body was parsed, not refused by the small parser");
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");

    // Only the exact import path gets the larger ceiling; a path that merely starts with it
    // keeps the ordinary limit.
    const nearMiss = await fetch(`${harness.base}/api/media-servers/import/extra`, { method: "POST", headers: { "content-type": "application/json" }, body: oversized });
    assert.equal(nearMiss.status, 413, "a near-miss route does not inherit the larger parser");
  });
});

test("import requires an administrator and restores nothing until the body is valid", async () => {
  await withHarness(async (harness) => {
    const denied = await api(harness.base, "/api/media-servers/import", { method: "POST", user: BOB, body: { version: 1, connections: [], libraries: [] } });
    assert.equal(denied.status, 403);
    const exported = await (await api(harness.base, "/api/media-servers/export")).json();
    assert.equal(JSON.stringify(exported).includes("msecret_"), false);
    const imported = await api(harness.base, "/api/media-servers/import", { method: "POST", body: exported });
    assert.equal(imported.status, 400, "a duplicate account is refused whole");
  });
});

test("the admin library inventory lists every attachment with its provider", async () => {
  await withHarness(async (harness) => {
    const response = await api(harness.base, "/api/media-servers/libraries");
    assert.equal(response.status, 200);
    const body = await response.json() as { libraries: Array<{ id: string; provider?: string; allowedUsers: string[] }> };
    assert.equal(body.libraries.length, 1);
    assert.equal(body.libraries[0]!.id, harness.libraryId);
    assert.equal(body.libraries[0]!.provider, "jellyfin");
    assert.deepEqual(body.libraries[0]!.allowedUsers, [BOB]);
    assert.equal((await api(harness.base, "/api/media-servers/libraries", { user: BOB })).status, 403, "a member is refused");
  });
});

test("a granted member lists verified sources and their own item state without an address", async () => {
  await withHarness(async (harness) => {
    harness.server.versionsOf.m1 = [{
      id: "v1",
      name: "1080p",
      audioLanguages: ["eng"],
      embeddedSubtitleLanguages: ["cze"],
    }];
    const sources = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/sources`, { user: BOB });
    assert.equal(sources.status, 200);
    const body = await sources.json() as { streams: Array<{ kind: string; provider?: string; libraryName?: string; remoteItem?: { itemId: string }; audioLanguages?: string[]; subtitleLanguages?: string[] }> };
    assert.equal(body.streams.length, 1);
    assert.equal(body.streams[0]!.kind, "remote");
    assert.equal(body.streams[0]!.provider, "jellyfin");
    assert.equal(body.streams[0]!.libraryName, "Films");
    assert.equal(body.streams[0]!.remoteItem?.itemId, "m1");
    assert.deepEqual(body.streams[0]!.audioLanguages, ["en"]);
    assert.deepEqual(body.streams[0]!.subtitleLanguages, ["cs"]);
    assert.equal(JSON.stringify(body).includes("media-server:"), false);

    const state = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/state`, { user: BOB });
    assert.equal(state.status, 200);
    const row = await state.json() as { key: string; favorite: boolean };
    assert.match(row.key, /^remote:[0-9a-f]{64}$/);
    assert.equal(row.favorite, false);

    const patched = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/state`, { method: "PATCH", user: BOB, body: { favorite: true, position: 5 } });
    assert.equal(patched.status, 200);
    assert.equal((await patched.json() as { favorite: boolean }).favorite, true);
    const reread = await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/state`, { user: BOB })).json() as { favorite: boolean; position: number };
    assert.equal(reread.favorite, true);
    assert.equal(reread.position, 5);

    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/state`, { method: "PATCH", user: BOB, body: { name: "x" } })).status, 400);
    harness.server.detailOf.s1 = { id: "s1", name: "Series", type: "series", providerIds: {} };
    harness.server.ancestorsOf.s1 = ["lib-1"];
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/s1/state`, { method: "PATCH", user: BOB, body: { position: 3 } })).status, 400);
  });
});

test("media-server progress is deferred, unchanged positions are ignored, and a final patch is immediate", async () => {
  await withHarness(async (harness) => {
    const path = `/api/remote-libraries/${harness.libraryId}/items/m1/state`;
    const report = { position: 60, duration: 7_200, mediaSourceId: "v1" };

    assert.equal((await api(harness.base, path, { method: "PATCH", user: BOB, body: report })).status, 200);
    assert.equal(harness.stateWrites, 0, "periodic progress stays in memory");
    await harness.store.flush();
    assert.equal(harness.stateWrites, 1);

    assert.equal((await api(harness.base, path, { method: "PATCH", user: BOB, body: { ...report, position: 60.5 } })).status, 200);
    await harness.store.flush();
    assert.equal(harness.stateWrites, 1, "an unchanged position is not written");

    assert.equal((await api(harness.base, path, { method: "PATCH", user: BOB, body: { ...report, position: 61, final: true } })).status, 200);
    assert.equal(harness.stateWrites, 2, "the last report is written before the response");
  });
});

test("a member's playback report is validated, accepted with 204 and handed to the reporter", async () => {
  await withHarness(async (harness) => {
    const path = `/api/remote-libraries/${harness.libraryId}/items/m1/playing`;
    const response = await api(harness.base, path, {
      method: "POST",
      user: BOB,
      body: { mediaSourceId: " v1 ", position: 12.5, paused: true, event: "progress" },
    });
    assert.equal(response.status, 204);
    assert.deepEqual(harness.playbackReports, [{ mediaSourceId: "v1", position: 12.5, paused: true, event: "progress" }]);
    assert.equal((await api(harness.base, path, { method: "POST", user: BOB, body: { mediaSourceId: "v1", position: 1, paused: false } })).status, 400);
    assert.equal((await api(harness.base, `${path}?unknown=1`, {
      method: "POST", user: BOB, body: { mediaSourceId: "v1", position: 1, paused: false, event: "stop" },
    })).status, 400);
  });
});

test("in a party only the recording device writes, and any device may end what it reported", async () => {
  await withHarness(async (harness) => {
    const item = `${harness.base}/api/remote-libraries/${harness.libraryId}/items/m1`;
    const send = (method: string, path: string, party: string, body: unknown) => fetch(`${item}${path}`, {
      method, headers: { "x-user": BOB, "x-party": party, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const skipped = await send("PATCH", "/state", "other-records", { position: 900, duration: 3600, final: true });
    assert.equal(skipped.status, 200);
    assert.equal((await skipped.json() as { position: number }).position, 0);
    assert.equal(harness.stateWrites, 0);
    const starred = await (await send("PATCH", "/state", "other-records", { favorite: true, position: 900 })).json() as { favorite: boolean; position: number };
    assert.deepEqual([starred.favorite, starred.position], [true, 0]);
    assert.equal((await send("PATCH", "/state", "records", { position: 900, duration: 3600 })).status, 200);
    const playing = { mediaSourceId: "v1", position: 900, paused: false };
    for (const event of ["progress", "stop"]) assert.equal((await send("POST", "/playing", "other-records", { ...playing, event })).status, 204);
    assert.deepEqual(harness.playbackReports.map((report) => report.event), ["stop"]);
  });
});

/** One canonical stored history row for the administrator. */
const seedHistory = (harness: Harness) => {
  const key = remoteProgressKey({ provider: "jellyfin", serverId: "server-1", accountId: "user-1", itemId: "m1" });
  return harness.store.update((state) => {
    const data = state.userData![ADA]!;
    data.remoteMedia = {
      [key]: {
        key, provider: "jellyfin", serverId: "server-1", accountId: "user-1", itemId: "m1", remoteLibraryId: "lib-1",
        type: "movie", name: "Alien", position: 5, duration: 100, favorite: false, watched: false,
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
  }).then(() => key);
};

test("a removal query is one exact flag and a body is refused before anything changes", async () => {
  await withHarness(async (harness) => {
    const key = await seedHistory(harness);
    for (const query of ["?forget[]=true", "?forget=yes", "?forget=1", "?forget=true&other=1", "?FORGET=true"]) {
      const refused = await api(harness.base, `/api/remote-libraries/${harness.libraryId}${query}`, { method: "DELETE" });
      assert.equal(refused.status, 400, query);
      assert.equal((await refused.json() as { messageKey?: string }).messageKey, "err.invalidRequest", query);
    }
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}`, { method: "DELETE", body: {} })).status, 400, "a removal carries no body");
    assert.equal((await api(harness.base, `/api/media-servers/${harness.connectionId}`, { method: "DELETE", body: { forget: true } })).status, 400);
    assert.equal(harness.store.remoteLibraries().length, 1, "a refused removal left everything in place");
    assert.equal(harness.store.mediaConnections().length, 1);
    assert.equal((harness.store.userData(ADA).remoteMedia as Record<string, unknown>)[key] !== undefined, true, "and touched no history");
  });
});

test("a removal keeps the history unless the exact flag forgets it", async () => {
  await withHarness(async (harness) => {
    const key = await seedHistory(harness);
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}?forget=false`, { method: "DELETE" })).status, 204);
    const kept = (harness.store.userData(ADA).remoteMedia as Record<string, { orphanedAt?: string }>)[key]!;
    assert.equal(typeof kept.orphanedAt, "string", "the row survives its library with the thirty days running");
  });
  await withHarness(async (harness) => {
    const key = await seedHistory(harness);
    assert.equal((await api(harness.base, `/api/media-servers/${harness.connectionId}?forget=true`, { method: "DELETE" })).status, 204);
    assert.equal((harness.store.userData(ADA).remoteMedia as Record<string, unknown>)[key], undefined, "forget removes it at once");
    assert.deepEqual(harness.store.remoteLibraries(), [], "together with the connection's libraries");
  });
});

const setMarks = (harness: Harness, itemId: string, body: unknown, user = BOB) =>
  api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/${itemId}/state`, { method: "PATCH", user, body });
const waiting = (harness: Harness, user = BOB) => Object.values(harness.store.userData(user).remoteMedia ?? {})
  .flatMap((record) => Object.keys((record as { unsent?: object }).unsent ?? {}));

test("only the marks of the chosen account made from then on reach the media server", async () => {
  await withHarness(async (harness) => {
    await setMarks(harness, "m1", { watched: true });
    const patch = (body: unknown, user = ADA) => api(harness.base, `/api/media-servers/${harness.connectionId}`, { method: "PATCH", user, body });
    assert.equal((await patch({ marksFrom: "nobody" })).status, 400);
    assert.equal((await patch({ marksFrom: BOB }, BOB)).status, 403);
    assert.equal((await (await patch({ marksFrom: BOB })).json() as { marksFrom?: string }).marksFrom, BOB);

    await setMarks(harness, "m1", { favorite: true }, ADA);
    await setMarks(harness, "m1", { position: 30, duration: 100, mediaSourceId: "v1", final: true });
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks, [], "nothing older, nobody else, no position");

    await setMarks(harness, "m1", { favorite: true });
    assert.deepEqual(waiting(harness), ["favorite"]);
    await harness.marks.deliver();
    await setMarks(harness, "m1", { watched: false });
    await setMarks(harness, "m1", { favorite: false });
    await setMarks(harness, "m1", { favorite: true });
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks, [["m1", "favorite", true], ["m1", "favorite", true], ["m1", "watched", false]]);
    assert.deepEqual(waiting(harness), []);
    const writes = harness.stateWrites;
    await harness.marks.deliver();
    assert.equal(harness.stateWrites, writes, "with nothing to send nothing is written");

    await setMarks(harness, "m1", { favorite: false });
    assert.equal((await (await patch({ marksFrom: null })).json() as { marksFrom?: string }).marksFrom, undefined);
    await patch({ marksFrom: BOB });
    await harness.marks.deliver();
    assert.equal(harness.server.marks.length, 3, "switching off forgets what waited");
  });
});

test("a star made on an episode stars its show on the media server, and taking it back sends one false", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: BOB });
    harness.server.detailOf.s1 = { id: "s1", name: "Show", type: "series", providerIds: {} };
    harness.server.ancestorsOf.s1 = ["lib-1"];
    for (const id of ["e1", "e2"]) {
      harness.server.detailOf[id] = { id, name: id, type: "episode", providerIds: {}, seriesId: "s1", seriesName: "Show", season: 1, episode: Number(id[1]) };
      harness.server.ancestorsOf[id] = ["lib-1"];
      await setMarks(harness, id, { favorite: true });
    }
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks, [["s1", "favorite", true]]);
    await setMarks(harness, "e1", { watched: true });
    await setMarks(harness, "e1", { favorite: false });
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks.slice(1), [["s1", "favorite", false], ["e1", "watched", true]]);
  });
});

test("a mark the media server did not take waits longer each time and never changes here", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: BOB });
    harness.server.errors.setMark = new MediaServerError("unavailable", "down");
    await setMarks(harness, "m1", { favorite: true });
    const tries = () => harness.server.calls.filter((call) => call === "setMark").length;
    await harness.marks.deliver();
    await harness.marks.deliver();
    assert.equal(tries(), 1, "not before its time");
    harness.later.ms = 61_000;
    await harness.marks.deliver();
    harness.later.ms = 130_000;
    await harness.marks.deliver();
    assert.equal(tries(), 2, "the second wait is longer");
    assert.deepEqual(waiting(harness), ["favorite"]);
    assert.equal((await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/state`, { user: BOB })).json() as { favorite: boolean }).favorite, true);
    harness.later.ms = 300_000;
    delete harness.server.errors.setMark;
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks, [["m1", "favorite", true]]);
    assert.deepEqual(waiting(harness), []);

    harness.server.errors.setMark = new MediaServerError("unavailable", "down");
    await setMarks(harness, "m1", { favorite: false });
    harness.later.ms = 8 * 86_400_000;
    await harness.marks.deliver();
    assert.deepEqual(waiting(harness), [], "after a week it is given up");
  });
});

test("one title the server refuses does not hold the others, and a title that is gone is forgotten", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: BOB });
    harness.server.detailOf.m2 = movie("m2", "Heat");
    harness.server.ancestorsOf.m2 = ["lib-1"];
    await setMarks(harness, "m1", { favorite: true });
    await setMarks(harness, "m2", { favorite: true });
    delete harness.server.detailOf.m1;
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks, [["m2", "favorite", true]]);
    assert.deepEqual(waiting(harness), []);
  });
});

test("a mark changed while it is being sent is sent again, and a withdrawn choice stops it", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: BOB });
    const hold = async (op: string, meanwhile: () => Promise<unknown>) => {
      let release!: () => void;
      let entered!: () => void;
      const reached = new Promise<void>((resolve) => { entered = resolve; });
      harness.server.nudge = { op, wait: new Promise<void>((resolve) => { release = resolve; }), entered };
      const sending = harness.marks.deliver();
      await reached;
      harness.server.nudge = undefined;
      await meanwhile();
      release();
      await sending;
    };
    await setMarks(harness, "m1", { watched: true });
    await hold("setMark", () => setMarks(harness, "m1", { watched: false }));
    assert.deepEqual(waiting(harness), ["watched"]);
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks, [["m1", "watched", true], ["m1", "watched", false]]);

    await setMarks(harness, "m1", { watched: true });
    await hold("detail", () => harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: null }));
    assert.equal(harness.server.marks.length, 2);
  });
});

test("a rating belongs to the title, is sent from either side of it and survives without an identity", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: BOB });
    harness.server.detailOf.m1 = { ...movie("m1", "Alien"), providerIds: { imdb: "tt0078748" } };
    harness.server.detailOf.m2 = movie("m2", "Home video");
    harness.server.ancestorsOf.m2 = ["lib-1"];
    harness.server.detailOf.e1 = { id: "e1", name: "e1", type: "episode", providerIds: {}, seriesId: "s1", season: 1, episode: 1 };
    harness.server.ancestorsOf.e1 = ["lib-1"];
    const rating = async (id: string) => (await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/${id}/state`, { user: BOB })).json() as { rating?: number }).rating;

    assert.equal((await (await setMarks(harness, "m1", { rating: 8 })).json() as { rating?: number }).rating, 8);
    await setMarks(harness, "m2", { rating: 3 });
    assert.equal((await setMarks(harness, "e1", { rating: 3 })).status, 400);
    for (const bad of [0, 11, 2.5, "8"]) assert.equal((await setMarks(harness, "m1", { rating: bad })).status, 400);
    assert.equal(ratingOf(harness.store.userData(BOB).ratings, "movie", ["tt0078748"]), 8);
    assert.deepEqual([await rating("m1"), await rating("m2")], [8, 3]);
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks.toSorted(), [["m1", "rating", 8], ["m2", "rating", 3]]);

    const writes = harness.stateWrites;
    await setMarks(harness, "m1", { rating: 8 });
    assert.equal(harness.stateWrites, writes, "the same rating again is no write");

    await harness.store.update((state) => {
      const data = structuredClone(state.userData![BOB]!);
      data.ratings = withRating(data.ratings, "movie", ["tt0078748", "tmdb:348"], null);
      harness.personal.noteRating(data, "movie", ["tt0078748", "tmdb:348"], BOB);
      state.userData = { ...state.userData, [BOB]: data };
    });
    assert.equal(await rating("m1"), undefined);
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks.slice(2), [["m1", "rating", null]]);

    harness.server.detailOf.m2 = { ...harness.server.detailOf.m2!, providerIds: { imdb: "tt0000001" } };
    assert.equal(await rating("m2"), 3, "a title identified later keeps it");
  });
});

test("a server without favourites or ratings is sent only what it keeps", async () => {
  const harness = await mount({ provider: "emby" });
  try {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: BOB });
    await setMarks(harness, "m1", { rating: 8 });
    await setMarks(harness, "m1", { favorite: true });
    assert.deepEqual(waiting(harness), ["favorite"]);
    assert.deepEqual([keepsFavorites("plex"), keepsRatings("plex"), keepsFavorites("jellyfin"), keepsRatings("jellyfin")], [false, true, true, true]);
  } finally { await harness.close(); }
});

test("an account that no longer sees the library or is switched off sends nothing", async () => {
  await withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: BOB });
    await setMarks(harness, "m1", { favorite: true });
    await harness.manager.patchLibrary(authority(admin), harness.libraryId, { allowedUsers: [] });
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks, waiting(harness)], [[], ["favorite"]]);

    await harness.manager.patchLibrary(authority(admin), harness.libraryId, { allowedUsers: [BOB] });
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks.splice(0), waiting(harness)], [[["m1", "favorite", true]], []], "sent once it sees it again");
    await setMarks(harness, "m1", { favorite: false });
    await harness.store.update((state) => { state.users!.find((user) => user.id === BOB)!.disabled = true; });
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks, waiting(harness)], [[], ["favorite"]]);
  });
});

const chooseBob = (harness: Harness) => harness.manager.patchConnection(authority(admin), harness.connectionId, { marksFrom: BOB });
const addFilm = (harness: Harness, id: string, imdb?: string, library = "lib-1") => {
  harness.server.detailOf[id] = { ...movie(id, id), providerIds: imdb ? { imdb } : {} };
  harness.server.ancestorsOf[id] = [library];
};
const bobRecords = (harness: Harness) => harness.store.userData(BOB).remoteMedia as Record<string, { itemId: string; favorite?: boolean; unsent?: object; orphanedAt?: string }>;
const rowOf = (harness: Harness, itemId: string) => Object.values(bobRecords(harness)).find((record) => record.itemId === itemId);

test("a proxy that answers for a stopped media server loses no mark", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    await setMarks(harness, "m1", { favorite: true });
    const missing = new MediaServerError("not-found", "no such page", 404);
    harness.server.errors = { detail: missing, info: missing };
    await harness.marks.deliver();
    assert.deepEqual(waiting(harness), ["favorite"]);
    harness.server.errors = { info: missing };
    harness.later.ms = 61_000;
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { name: "Renamed" });
    harness.server.errors = {};
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks, waiting(harness)], [[["m1", "favorite", true]], []]);
  });
});

test("a title one media server refuses waits alone, and the others go on", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    addFilm(harness, "m2");
    harness.server.refusing.add("m1");
    await setMarks(harness, "m1", { favorite: true });
    const tries = () => harness.server.calls.filter((call) => call === "setMark").length;
    for (const ms of [0, 61_000, 200_000]) { harness.later.ms = ms; await harness.marks.deliver(); }
    assert.equal(tries(), 3);
    await setMarks(harness, "m2", { favorite: true });
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks, [["m2", "favorite", true]]);
    assert.equal(tries(), 4, "the refused one is not asked for before its time");
    harness.server.refusing.clear();
    harness.later.ms = 3_600_000;
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks.slice(1), [["m1", "favorite", true]]);
  });
});

test("a server down behind a gateway is asked about one mark, not about all of them", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    for (const id of ["m2", "m3"]) { addFilm(harness, id); await setMarks(harness, id, { favorite: true }); }
    harness.server.errors.detail = new MediaServerError("unavailable", "bad gateway", 502);
    harness.server.calls = [];
    await harness.marks.deliver();
    assert.equal(harness.server.calls.filter((call) => call === "detail").length, 1);
    assert.equal(waiting(harness).length, 2);
  });
});

test("a mark leaves on its own, and a failed save does not stop the later ones", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    /** Lets the timer run out, and waits until the next one is set. */
    const fire = async () => {
      harness.timers.splice(0).at(-1)!.work();
      for (let turn = 0; !harness.timers.length && turn < 200; turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    harness.personal.onUnsent = () => harness.marks.kick();
    await fire();
    harness.timers.length = 0;
    await setMarks(harness, "m1", { favorite: true });
    assert.deepEqual(harness.timers.map(({ ms }) => ms), [2_000]);
    const settle = harness.personal.settle;
    harness.personal.settle = async () => { throw new Error("disk full"); };
    await fire();
    harness.personal.settle = settle;
    assert.deepEqual(harness.server.marks, [["m1", "favorite", true]]);
    assert.equal(harness.timers.length, 1);
    assert.ok(harness.timers[0]!.ms > 0 && harness.timers[0]!.ms <= 60_000);
    harness.later.ms = 61_000;
    await fire();
    assert.deepEqual(waiting(harness), []);
  });
});

test("a mark of a title met in two libraries goes through the one the account sees", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    harness.server.libraries.push({ id: "lib-2", name: "More", type: "movie" });
    const second = (await harness.manager.attachLibrary(authority(admin), harness.connectionId, { remoteId: "lib-2" })).id;
    await harness.manager.patchLibrary(authority(admin), second, { allowedUsers: [BOB] });
    const show = { type: "series" as const, providerIds: { imdb: "tt5" } };
    harness.server.detailOf.s1 = { id: "s1", name: "Show", ...show };
    harness.server.ancestorsOf.s1 = ["lib-1", "lib-2"];
    for (const [id, library] of [["e1", harness.libraryId], ["e2", second]] as const) {
      harness.server.detailOf[id] = { id, name: id, type: "episode", providerIds: {}, seriesId: "s1", season: 1, episode: Number(id[1]) };
      harness.server.ancestorsOf[id] = ["lib-1", "lib-2"];
      await api(harness.base, `/api/remote-libraries/${library}/items/${id}/state`, { method: "PATCH", user: BOB, body: { watched: true } });
    }
    await harness.marks.deliver();
    harness.server.marks = [];
    await harness.manager.patchLibrary(authority(admin), harness.libraryId, { allowedUsers: [] });
    await harness.store.update((state) => {
      const data = structuredClone(state.userData![BOB]!);
      data.ratings = withRating({}, "series", ["tt5"], 4);
      harness.personal.noteRating(data, "series", ["tt5"], BOB);
      state.userData = { ...state.userData, [BOB]: data };
    });
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks.splice(0), waiting(harness)], [[["s1", "rating", 4]], []]);
    await api(harness.base, `/api/remote-libraries/${second}/items/s1/state`, { method: "PATCH", user: BOB, body: { rating: 9 } });
    assert.deepEqual(waiting(harness), ["rating"], "one record waits for the whole show");
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks, waiting(harness)], [[["s1", "rating", 9]], []]);
  });
});

test("a star taken off a copy that is gone goes off the other copy on the media server too", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    addFilm(harness, "m1", "tt1");
    addFilm(harness, "m2", "tt1");
    for (const id of ["m1", "m2"]) await setMarks(harness, id, { favorite: true });
    await harness.marks.deliver();
    harness.server.marks = [];
    delete harness.server.detailOf.m1;
    harness.manager.forgetTitleData(harness.connectionId);
    assert.equal((await setMarks(harness, "m1", { favorite: false })).status, 200);
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks, waiting(harness)], [[["m2", "favorite", false]], []]);
  });
});

test("a star taken off in the catalogue is noted, and history of a detached library keeps its countdown", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    addFilm(harness, "m1", "tt1");
    await setMarks(harness, "m1", { favorite: true });
    await harness.marks.deliver();
    const inCatalogue = (change: (data: UserData) => void) => harness.store.update((state) => {
      const data = structuredClone(state.userData![BOB]!);
      change(data);
      state.userData = { ...state.userData, [BOB]: data };
    });
    await inCatalogue((data) => harness.personal.clearTitleFavorites(data, "movie:tt1", BOB));
    assert.deepEqual(waiting(harness), ["favorite"]);
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks.at(-1), ["m1", "favorite", false]);

    await setMarks(harness, "m1", { favorite: true });
    await harness.marks.deliver();
    await harness.manager.deleteLibrary(authority(admin), harness.libraryId, undefined, { forget: false });
    const since = rowOf(harness, "m1")!.orphanedAt;
    assert.ok(since);
    await inCatalogue((data) => {
      harness.personal.clearTitleFavorites(data, "movie:tt1", BOB);
      harness.personal.noteRating(data, "movie", ["tt1"], BOB);
    });
    assert.equal(rowOf(harness, "m1")!.orphanedAt, since);
    assert.deepEqual([rowOf(harness, "m1")!.favorite, waiting(harness)], [false, []]);
  });
});

test("a full account forgets a title whose mark waits last", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    await setMarks(harness, "m1", { favorite: true });
    await harness.marks.deliver();
    await setMarks(harness, "m1", { favorite: false });
    await harness.store.update((state) => {
      const data = state.userData![BOB]!;
      const [[, row]] = Object.entries(data.remoteMedia!) as [[string, Record<string, unknown>]];
      const map: Record<string, unknown> = { ...data.remoteMedia };
      for (let index = 0; Object.keys(map).length < 1000; index += 1) {
        const itemId = `x${index}`;
        const key = remoteProgressKey({ provider: "jellyfin", serverId: row.serverId as string, accountId: row.accountId as string, itemId });
        map[key] = { ...row, key, itemId, unsent: undefined, updatedAt: new Date().toISOString() };
      }
      state.userData = { ...state.userData, [BOB]: { ...data, remoteMedia: map } };
    });
    addFilm(harness, "m2");
    assert.equal((await setMarks(harness, "m2", { watched: true })).status, 200);
    await harness.marks.deliver();
    assert.deepEqual(harness.server.marks.filter(([id]) => id === "m1").at(-1), ["m1", "favorite", false]);
  });
});

test("a Plex number given to another title takes no mark, but one identified here does", async () => {
  const harness = await mount({ provider: "plex" });
  try {
    await chooseBob(harness);
    const plex = (imdb: string, plexGuid: string) => { harness.server.detailOf.m1 = { ...movie("m1", imdb), providerIds: { imdb }, plexGuid }; return harness.server.detailOf.m1; };
    plex("tt1", "plex://movie/a");
    await setMarks(harness, "m1", { watched: true });
    plex("tt2", "plex://movie/b");
    assert.deepEqual(waiting(harness), ["watched"]);
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks, waiting(harness)], [[], []]);

    plex("tt1", "plex://movie/a");
    await setMarks(harness, "m1", { watched: false });
    await harness.personal.retitle({ provider: "plex", serverId: harness.server.serverId, item: plex("tt2", "plex://movie/b") });
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks, waiting(harness)], [[["m1", "watched", false]], []]);
  } finally { await harness.close(); }
});

test("a rating stays with its title when an item becomes another one or its id is used again", async () => {
  await withHarness(async (harness) => {
    await chooseBob(harness);
    addFilm(harness, "m1", "tt1");
    await setMarks(harness, "m1", { watched: true });
    await harness.marks.deliver();
    harness.server.marks = [];
    const rateInCatalogue = (id: string, value: number | null) => harness.store.update((state) => {
      const data = structuredClone(state.userData![BOB]!);
      data.ratings = withRating(data.ratings, "movie", harness.personal.ratedIds(data, "movie", [id]), value);
      harness.personal.noteRating(data, "movie", [id], BOB);
      state.userData = { ...state.userData, [BOB]: data };
    });
    const rating = async (id: string) => (await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/${id}/state`, { user: BOB })).json() as { rating?: number }).rating;
    const identified = (imdb: string) => { addFilm(harness, "m1", imdb); return harness.personal.retitle({ provider: "jellyfin", serverId: harness.server.serverId, item: harness.server.detailOf.m1! }); };
    await harness.store.update((state) => { state.userData![BOB]!.ratings = withRating({}, "movie", ["tt1"], 9)!; harness.personal.noteRating(state.userData![BOB]!, "movie", ["tt1"], BOB); });
    assert.deepEqual(waiting(harness), ["rating"]);
    await identified("tt2");
    await harness.marks.deliver();
    assert.deepEqual([harness.server.marks, waiting(harness)], [[], []], "the new title loses no rating on the server");

    addFilm(harness, "m3");
    await setMarks(harness, "m3", { rating: 5 });
    await harness.personal.retitle({ provider: "jellyfin", serverId: harness.server.serverId, item: { ...harness.server.detailOf.m3!, providerIds: { imdb: "tt3" } } });
    addFilm(harness, "m3", "tt3");
    await rateInCatalogue("tt3", 8);
    assert.equal(await rating("m3"), 8);
    await rateInCatalogue("tt3", null);
    assert.equal(await rating("m3"), undefined, "the first one does not come back");

    await setMarks(harness, "m3", { rating: 7 });
    await harness.personal.forgetGoneTitles({ provider: "jellyfin", serverId: harness.server.serverId, itemIds: new Set(["m3"]) });
    addFilm(harness, "m3", "tt4");
    assert.equal(await rating("m3"), undefined);
    assert.equal(ratingOf(harness.store.userData(BOB).ratings, "movie", ["tt3"]), 7);
  });
});

/** An administrator allowed changes on the server, and Bob manages the files of the library. */
const withDeletion = (run: (harness: Harness, title: { preview(user?: string): Promise<Response>; remove(body: unknown, user?: string): Promise<Response>; token(user?: string): Promise<string> }) => Promise<void>) =>
  withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { allowChanges: true });
    await harness.store.update((state) => { state.remoteLibraries![0]!.roleOverrides = { [BOB]: "library-manager" }; });
    const at = `/api/remote-libraries/${harness.libraryId}/items/m1`;
    const preview = (user = BOB) => api(harness.base, `${at}/deletion`, { method: "POST", user });
    await run(harness, {
      preview,
      remove: (body, user = BOB) => api(harness.base, `${at}/delete`, { method: "POST", user, body }),
      token: async (user = BOB) => (await (await preview(user)).json() as { token: string }).token,
    });
  });

const keyOf = async (response: Response) => [response.status, (await response.json() as { messageKey?: string }).messageKey];

test("a delete shows what goes, happens once, and leaves the title in nobody's lists but in their history", async () => {
  await withDeletion(async (harness, title) => {
    const state = `/api/remote-libraries/${harness.libraryId}/items/m1/state`;
    await api(harness.base, state, { method: "PATCH", user: BOB, body: { watched: true, favorite: true } });
    await api(harness.base, state, { method: "PATCH", body: { position: 40, duration: 100, mediaSourceId: "v1" } });
    const shown = await title.preview();
    assert.equal(shown.headers.get("cache-control")?.includes("no-store"), true);
    const { token, ...rest } = await shown.json() as { token: string };
    assert.deepEqual(rest, { name: "Alien", type: "movie", server: "Media", library: "Films", episodes: 0, versions: 1 });
    assert.deepEqual(harness.server.deleted, []);

    const done = await title.remove({ token });
    assert.deepEqual([done.status, await done.json()], [200, { outcome: "deleted" }]);
    assert.deepEqual(harness.server.deleted, ["m1"]);
    assert.equal(harness.searchesDropped, 1);
    assert.deepEqual(Object.keys(harness.store.userData(ADA).remoteMedia ?? {}), []);
    const [kept] = Object.entries(harness.store.userData(BOB).remoteMedia ?? {}) as Array<[string, Record<string, unknown>]>;
    assert.equal(kept![1].watched, true);
    assert.equal(kept![1].favorite, false);

    harness.server.detailOf.m1 = movie("m1", "Another film");
    const reused = await (await api(harness.base, state, { user: BOB })).json() as { watched: boolean; favorite: boolean };
    assert.deepEqual([reused.watched, reused.favorite], [false, false], "a new title under the id starts clean");
    assert.equal((await title.remove({ token })).status, 409);
    assert.deepEqual(harness.server.deleted, ["m1"]);
  });
});

test("a whole folder is named by its last part only and the title has to be typed", async () => {
  await withDeletion(async (harness, title) => {
    harness.server.deletion = { folder: "/srv/films/Alien (1979)" };
    const shown = await (await title.preview()).json() as { token: string; folder: string; confirmTitle: string };
    assert.equal(shown.folder, "Alien (1979)");
    assert.equal(shown.confirmTitle, "Alien");
    assert.equal(JSON.stringify(shown).includes("/srv"), false);
    assert.deepEqual(await keyOf(await title.remove({ token: shown.token })), [400, "err.remoteDeleteTitle"]);
    assert.deepEqual(await keyOf(await title.remove({ token: shown.token, title: "Aliens" })), [400, "err.remoteDeleteTitle"]);
    assert.deepEqual(harness.server.deleted, []);
    assert.equal((await title.remove({ token: shown.token, title: "  alien " })).status, 200);
  });
});

test("anything that changed since the dialog refuses the delete", async () => {
  const changes: Array<[string, (harness: Harness) => void | Promise<unknown>]> = [
    ["the files", ({ server }) => { server.deletion = { stamp: ["two"] }; }],
    ["the title", ({ server }) => { server.detailOf.m1 = movie("m1", "Aliens"); }],
    ["the folder", ({ server }) => { server.deletion = { folder: "/srv/films" }; }],
    ["another episode", ({ server }) => { server.deletion = { episodeIds: ["e1"] }; }],
  ];
  for (const [name, change] of changes) {
    await withDeletion(async (harness, title) => {
      const token = await title.token();
      await change(harness);
      const answer = await keyOf(await title.remove({ token }));
      assert.equal(answer[0], 409, name);
      assert.deepEqual(harness.server.deleted, [], name);
      assert.equal((await title.remove({ token })).status, 409, `${name}: the token is used up`);
    });
  }
});

test("a confirmation belongs to the account and the title it was shown for", async () => {
  await withDeletion(async (harness, title) => {
    const token = await title.token();
    assert.equal((await title.remove({ token }, ADA)).status, 409);
    const other = await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m2/delete`, { method: "POST", user: BOB, body: { token } });
    assert.equal(other.status, 409);
    for (const body of [{}, { token: "x" }, { token: 1 }, []]) assert.equal((await title.remove(body)).status, 409);
    assert.deepEqual(harness.server.deleted, []);
    assert.equal((await title.remove({ token })).status, 200, "a refused stranger does not use it up");
  });
});

test("without the right, the switch or the library there is no delete and no offer of one", async () => {
  const offered = async (harness: Harness, user = BOB) =>
    (await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`, { user })).json() as { capabilities: { delete: boolean } }).capabilities.delete;
  await withDeletion(async (harness, title) => {
    assert.equal(await offered(harness), true);
    const token = await title.token();
    await harness.store.update((state) => { delete state.remoteLibraries![0]!.roleOverrides; });
    assert.equal(await offered(harness), false);
    assert.equal(await offered(harness, ADA), true);
    assert.equal((await title.preview()).status, 403);
    assert.equal((await title.remove({ token })).status, 403);

    const adminToken = await title.token(ADA);
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { allowChanges: false });
    assert.equal(await offered(harness, ADA), false);
    assert.equal((await title.preview(ADA)).status, 403);
    assert.equal((await title.remove({ token: adminToken }, ADA)).status, 403);
    assert.deepEqual(harness.server.deleted, []);
  });
  await withHarness(async (harness) => {
    assert.equal(harness.store.mediaConnections()[0]!.allowChanges, undefined, "off for a new connection");
    assert.equal(await offered(harness, ADA), false);
  });
});

test("an item or a server that lets nothing go is not offered for deleting", async () => {
  await withDeletion(async (harness) => {
    const offered = async () => (await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`)).json() as { item: object; capabilities: { delete: boolean } });
    harness.server.detailOf.m1 = { ...movie("m1", "Alien"), canDelete: false };
    const refused = await offered();
    assert.equal(refused.capabilities.delete, false);
    assert.equal("canDelete" in refused.item, false);
  });
  await withDeletion(async (harness) => {
    harness.server.rights = { delete: "none", identify: false, refresh: true };
    const answer = await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`)).json() as { capabilities: { delete: boolean } };
    assert.equal(answer.capabilities.delete, false);
    const changes = await api(harness.base, `/api/media-servers/${harness.connectionId}/changes`);
    assert.deepEqual([changes.status, await changes.json()], [200, { delete: "none", identify: false, refresh: true }]);
    assert.equal((await api(harness.base, `/api/media-servers/${harness.connectionId}/changes`, { user: BOB })).status, 403);
  });
});

test("the right withdrawn while the delete waits stops it", async () => {
  await withDeletion(async (harness, title) => {
    const token = await title.token();
    let entered!: () => void;
    let go!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    harness.server.nudge = { op: "deletion", wait: new Promise<void>((resolve) => { go = resolve; }), entered };
    const answer = title.remove({ token });
    await started;
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { allowChanges: false });
    go();
    assert.equal((await answer).status, 403);
    assert.deepEqual(harness.server.deleted, []);
  });
});

test("a title in another library is left to somebody who manages that one too", async () => {
  await withDeletion(async (harness, title) => {
    harness.server.libraries.push({ id: "lib-2", name: "Everything", type: "movie" });
    const other = await harness.manager.attachLibrary(authority(admin), harness.connectionId, { remoteId: "lib-2" });
    assert.equal((await title.preview()).status, 200, "the other library keeps its files elsewhere");
    harness.server.holding = ["lib-2"];
    assert.deepEqual(await keyOf(await title.preview()), [403, "err.remoteDeleteElsewhere"]);
    assert.equal((await title.preview(ADA)).status, 200);
    harness.server.errors.libraryHolds = new MediaServerError("delete-unclear", "no titles");
    harness.server.holding = [];
    assert.deepEqual(await keyOf(await title.preview()), [409, "err.remoteDeleteUnchecked"]);
    delete harness.server.errors.libraryHolds;
    harness.server.holding = ["lib-2"];
    await harness.store.update((state) => {
      const library = state.remoteLibraries!.find((entry) => entry.id === other.id)!;
      library.allowedUsers = [BOB];
      library.roleOverrides = { [BOB]: "library-manager" };
    });
    assert.equal((await title.preview()).status, 200);
  });
});

test("a title somebody plays or copies is refused, also when it starts after the dialog", async () => {
  await withDeletion(async (harness, title) => {
    const token = await title.token();
    harness.inUse.add("m1");
    assert.deepEqual(await keyOf(await title.remove({ token })), [409, "err.remoteDeleteInUse"]);
    assert.deepEqual(await keyOf(await title.preview()), [409, "err.remoteDeleteInUse"]);
    assert.deepEqual(harness.server.deleted, []);
  });
});

test("the other versions a server lists as titles of their own count as part of the title", async () => {
  await withDeletion(async (harness, title) => {
    harness.server.detailOf.m2 = movie("m2", "Alien 4K");
    harness.server.deletion = { alsoIds: ["m2"] };
    harness.inUse.add("m2");
    assert.deepEqual(await keyOf(await title.preview()), [409, "err.remoteDeleteInUse"]);
    harness.inUse.clear();
    await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m2/state`, { method: "PATCH", user: ADA, body: { favorite: true } });
    const token = await title.token();
    harness.server.deletion = { alsoIds: ["m2", "m3"] };
    assert.equal((await title.remove({ token })).status, 409, "another version came");
    harness.server.deletion = { alsoIds: ["m2"] };
    assert.deepEqual(await (await title.remove({ token: await title.token() })).json(), { outcome: "deleted" });
    assert.deepEqual(Object.keys(harness.store.userData(ADA).remoteMedia ?? {}), []);
  });
});

test("the answer says what became of the title, whatever the server answered, and never sends twice", async () => {
  const timeout = new MediaServerError("timeout", "too late");
  const cases: Array<[string, MediaServerError | undefined, (server: FakeServer) => void, string]> = [
    ["timed out but deleted", timeout, (server) => { delete server.detailOf.m1; }, "gone"],
    ["timed out and still there", timeout, () => undefined, "unknown"],
    ["failed and still there", new MediaServerError("unavailable", "broken", 500), () => undefined, "not-deleted"],
    ["a proxy gave up waiting", new MediaServerError("unavailable", "gateway", 504), () => undefined, "unknown"],
    ["accepted and still there", undefined, () => undefined, "not-deleted"],
    ["nobody answers any more", timeout, (server) => { server.errors.detail = new MediaServerError("unavailable", "down"); }, "unknown"],
  ];
  for (const [name, error, onDelete, outcome] of cases) {
    await withDeletion(async (harness, title) => {
      await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/state`, { method: "PATCH", user: BOB, body: { favorite: true } });
      const token = await title.token();
      harness.server.onDelete = () => onDelete(harness.server);
      if (error) harness.server.errors.deleteItem = error;
      assert.deepEqual(await (await title.remove({ token })).json(), { outcome }, name);
      assert.deepEqual(harness.server.deleted, ["m1"], name);
      assert.equal(Object.keys(harness.store.userData(BOB).remoteMedia ?? {}).length, outcome === "gone" ? 0 : 1, name);
    });
  }
});

test("a refusal of the server is said as one and does not sign the connection out", async () => {
  await withDeletion(async (harness, title) => {
    const token = await title.token();
    harness.server.onDelete = () => undefined;
    harness.server.errors.deleteItem = new MediaServerError("authentication-required", "refused", 401);
    assert.deepEqual(await keyOf(await title.remove({ token })), [403, "err.remoteDeleteNotAllowed"]);
    const listed = await harness.manager.listConnections(authority(admin));
    assert.equal(JSON.stringify(listed).includes("reauthentication"), false);
  });
});

test("a delete goes on when the browser that asked for it is gone", async () => {
  await withDeletion(async (harness, title) => {
    const token = await title.token();
    let entered!: () => void;
    let go!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    harness.server.nudge = { op: "deleteItem", wait: new Promise<void>((resolve) => { go = resolve; }), entered };
    const leaving = new AbortController();
    const answer = fetch(`${harness.base}/api/remote-libraries/${harness.libraryId}/items/m1/delete`, {
      method: "POST", headers: { "content-type": "application/json", "x-user": BOB }, body: JSON.stringify({ token }), signal: leaving.signal,
    }).catch(() => undefined);
    await started;
    leaving.abort();
    await answer;
    go();
    for (let tries = 0; tries < 100 && !harness.searchesDropped; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
    assert.equal(harness.searchesDropped, 1);
    assert.deepEqual(harness.server.deleted, ["m1"]);
  });
});

/** Bob edits titles of the library, and the server offers two films. */
const withMatching = (run: (harness: Harness, title: { search(body?: unknown, user?: string): Promise<Response>; apply(body: unknown, user?: string): Promise<Response>; token(user?: string): Promise<string>; at: string }) => Promise<void>) =>
  withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { allowChanges: true });
    await harness.store.update((state) => { state.remoteLibraries![0]!.roleOverrides = { [BOB]: "library-manager" }; });
    harness.server.matches = [
      { name: "Aliens", year: 1986, overview: "They are back.", image: "https://images.example/aliens.jpg", source: "TheMovieDb", ids: { Imdb: "tt0090605", Tmdb: "679" } },
      { name: "Alien 3", ids: { Imdb: "tt0103644" } },
    ];
    const at = `/api/remote-libraries/${harness.libraryId}/items/m1`;
    const search = (body: unknown = { title: "Aliens", year: 1986 }, user = BOB) => api(harness.base, `${at}/matches`, { method: "POST", user, body });
    await run(harness, {
      at, search,
      apply: (body, user = BOB) => api(harness.base, `${at}/match`, { method: "POST", user, body }),
      token: async (user = BOB) => (await (await search(undefined, user)).json() as { token: string }).token,
    });
  });

test("a title is identified by a number, and every account's records learn its new name", async () => {
  await withMatching(async (harness, title) => {
    harness.server.detailOf.m1 = { ...movie("m1", "Alien"), providerIds: { imdb: "tt0078748" } };
    await api(harness.base, `${title.at}/state`, { method: "PATCH", body: { position: 40, duration: 100, mediaSourceId: "v1" } });
    const shown = await title.search({ title: " Aliens ", year: 1986 });
    const { token, ...rest } = await shown.json() as { token: string };
    assert.deepEqual(harness.server.queries, [{ title: "Aliens", year: 1986 }]);
    assert.deepEqual(rest, { name: "Alien", type: "movie", server: "Media", library: "Films", items: [
      { id: "0", name: "Aliens", year: 1986, overview: "They are back.", source: "TheMovieDb", poster: `/api/images/${Buffer.from("https://images.example/aliens.jpg").toString("base64url")}` },
      { id: "1", name: "Alien 3" },
    ] });
    assert.deepEqual(harness.server.applied, []);

    const done = await title.apply({ token, id: "0" });
    assert.deepEqual([done.status, await done.json()], [200, { outcome: "changed", itemId: "m1", name: "Aliens" }]);
    assert.deepEqual(harness.server.applied, [["m1", harness.server.matches[0]]]);
    assert.equal(harness.searchesDropped, 1);
    const [record] = Object.values(harness.store.userData(ADA).remoteMedia ?? {}) as Array<Record<string, unknown>>;
    assert.deepEqual([record!.name, record!.position], ["Aliens", 40]);
    assert.equal(JSON.stringify(record!.title).includes("tt0090605"), true);
    const read = await (await api(harness.base, title.at, { user: BOB })).json() as { item: { name: string } };
    assert.equal(read.item.name, "Aliens", "the held detail is not answered any more");
    assert.deepEqual(await keyOf(await title.apply({ token, id: "0" })), [409, "err.remoteMatchChanged"], "a search serves one change");
  });
});

test("a series passes its new title on to the episodes somebody watched", async () => {
  await withMatching(async (harness, title) => {
    harness.server.detailOf.m1 = { id: "m1", name: "Old show", type: "series", providerIds: { imdb: "tt0000001" } };
    harness.server.detailOf.e1 = { id: "e1", name: "Pilot", type: "episode", providerIds: {}, seriesId: "m1", season: 1, episode: 1 };
    harness.server.ancestorsOf.e1 = ["lib-1"];
    const watch = () => api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/e1/state`, { method: "PATCH", user: BOB, body: { watched: true } });
    await watch();
    const record = () => (Object.values(harness.store.userData(BOB).remoteMedia ?? {}) as Array<Record<string, unknown>>)[0]!;
    assert.equal(JSON.stringify(record().title).includes("tt0000001"), true);
    assert.equal((await title.apply({ token: await title.token(), id: "0" })).status, 200);
    assert.deepEqual([record().name, record().watched, JSON.stringify(record().title).includes("tt0090605")], ["Pilot", true, true]);
    await watch();
    assert.equal(JSON.stringify(record().title).includes("tt0090605"), true, "the series is not remembered under the old ids");
  });
});

test("a found title is taken only by the account, for the item and while it is the same", async () => {
  await withMatching(async (harness, title) => {
    const token = await title.token();
    assert.equal((await title.apply({ token, id: "0" }, ADA)).status, 409);
    assert.equal((await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m2/match`, { method: "POST", user: BOB, body: { token, id: "0" } })).status, 409);
    for (const id of ["2", "-1", "0x0", 0, undefined, "__proto__"]) assert.equal((await title.apply({ token, id })).status, 400, String(id));
    for (const body of [{}, [], { token: "x", id: "0" }]) assert.equal((await title.apply(body)).status, 409);
    harness.server.detailOf.m1 = movie("m1", "Somebody was faster");
    assert.deepEqual(await keyOf(await title.apply({ token, id: "0" })), [409, "err.remoteMatchChanged"]);
    assert.deepEqual(harness.server.applied, []);
  });
});

test("a search takes a title and a year, and only of a film or a series", async () => {
  await withMatching(async (harness, title) => {
    for (const body of [{}, { title: " " }, { title: "x".repeat(257) }, { title: "a\u0000" }, { title: "a", year: "1986" }, { title: "a", year: 86 }]) {
      assert.equal((await title.search(body)).status, 400, JSON.stringify(body));
    }
    harness.server.detailOf.m1 = { ...movie("m1"), type: "episode" };
    assert.equal((await title.search()).status, 400);
    assert.deepEqual(harness.server.queries, []);
  });
});

test("without the right, the switch or the server's leave nothing is identified, refreshed or offered", async () => {
  const offered = async (harness: Harness, at: string, user = BOB) => {
    const { capabilities } = await (await api(harness.base, at, { user })).json() as { capabilities: { identify: boolean; refresh?: boolean } };
    return [capabilities.identify, capabilities.refresh === true];
  };
  await withMatching(async (harness, title) => {
    const refresh = (user = BOB) => api(harness.base, `${title.at}/refresh`, { method: "POST", user });
    assert.deepEqual(await offered(harness, title.at), [true, true]);
    const token = await title.token();
    await harness.store.update((state) => { delete state.remoteLibraries![0]!.roleOverrides; });
    assert.deepEqual(await offered(harness, title.at), [false, false]);
    for (const answer of [await title.search(), await title.apply({ token, id: "0" }), await refresh()]) assert.equal(answer.status, 403);
    const adminToken = await title.token(ADA);
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { allowChanges: false });
    assert.deepEqual(await offered(harness, title.at, ADA), [false, false]);
    for (const answer of [await title.search(undefined, ADA), await title.apply({ token: adminToken, id: "0" }, ADA), await refresh(ADA)]) assert.equal(answer.status, 403);
    assert.deepEqual([harness.server.applied, harness.server.refreshed], [[], []]);
  });
  await withMatching(async (harness, title) => {
    harness.server.rights = { delete: "all", identify: false, refresh: false };
    assert.deepEqual(await offered(harness, title.at), [false, false]);
    assert.deepEqual(await keyOf(await title.search()), [403, "err.remoteChangeNotAllowed"]);
    assert.deepEqual(await keyOf(await api(harness.base, `${title.at}/refresh`, { method: "POST", user: BOB })), [403, "err.remoteChangeNotAllowed"]);
    assert.deepEqual(harness.server.refreshed, []);
  });
});

test("a title the library already holds is joined only when that was agreed to", async () => {
  await withMatching(async (harness, title) => {
    await api(harness.base, `${title.at}/state`, { method: "PATCH", body: { position: 40, duration: 100, mediaSourceId: "v1" } });
    harness.server.twin = { id: "m9", episodeIds: ["e1"] };
    harness.server.onApply = () => { delete harness.server.detailOf.m1; };
    const token = await title.token();
    assert.deepEqual(await keyOf(await title.apply({ token, id: "0" })), [409, "err.remoteMatchJoins"]);
    for (const id of ["m1", "e1"]) {
      harness.inUse.clear();
      harness.inUse.add(id);
      assert.deepEqual(await keyOf(await title.apply({ token, id: "0", join: true })), [409, "err.remoteDeleteInUse"], id);
    }
    assert.deepEqual(harness.server.applied, []);
    harness.inUse.clear();
    assert.deepEqual(await (await title.apply({ token, id: "0", join: true })).json(), { outcome: "joined", itemId: "m9", name: "Aliens" });
    assert.deepEqual(Object.keys(harness.store.userData(ADA).remoteMedia ?? {}), []);
  });
});

test("the answer says what became of the identification, and it is never sent twice", async () => {
  const timeout = new MediaServerError("timeout", "too late");
  const named = (server: FakeServer) => { server.detailOf.m1 = { ...movie("m1", "Aliens"), providerIds: { imdb: "tt0090605" } }; };
  const cases: Array<[string, MediaServerError | undefined, (server: FakeServer) => void, string]> = [
    ["timed out but changed", timeout, named, "changed"],
    ["timed out and as before", timeout, () => undefined, "unknown"],
    ["failed and as before", new MediaServerError("unavailable", "broken", 500), () => undefined, "not-changed"],
    ["a proxy gave up waiting", new MediaServerError("unavailable", "gateway", 504), () => undefined, "unknown"],
    ["accepted and nothing to see yet", undefined, () => undefined, "unknown"],
    ["nobody answers any more", undefined, (server) => { server.errors.detail = new MediaServerError("unavailable", "down"); }, "unknown"],
    ["gone without a title to join", undefined, (server) => { delete server.detailOf.m1; }, "unknown"],
  ];
  for (const [name, error, onApply, outcome] of cases) {
    await withMatching(async (harness, title) => {
      const token = await title.token();
      harness.server.onApply = () => onApply(harness.server);
      if (error) harness.server.errors.applyMatch = error;
      assert.equal((await (await title.apply({ token, id: "0" })).json() as { outcome: string }).outcome, outcome, name);
      assert.equal(harness.server.applied.length, 1, name);
    });
  }
  await withMatching(async (harness, title) => {
    const token = await title.token();
    harness.server.onApply = () => undefined;
    harness.server.errors.applyMatch = new MediaServerError("authentication-required", "refused", 401);
    assert.deepEqual(await keyOf(await title.apply({ token, id: "0" })), [403, "err.remoteChangeNotAllowed"]);
  });
});

test("choosing the title it already is counts as done", async () => {
  await withMatching(async (harness, title) => {
    harness.server.detailOf.m1 = { ...movie("m1", "Aliens"), providerIds: { imdb: "tt0090605" } };
    const token = await title.token();
    harness.server.onApply = () => undefined;
    assert.deepEqual(await (await title.apply({ token, id: "0" })).json(), { outcome: "changed", itemId: "m1", name: "Aliens" });
  });
});

test("another connection to the same server does not bring the old title back", async () => {
  await withMatching(async (harness, title) => {
    harness.server.detailOf.m1 = { id: "m1", name: "Old show", type: "series", providerIds: { imdb: "tt0000001" } };
    harness.server.detailOf.e1 = { id: "e1", name: "Pilot", type: "episode", providerIds: {}, seriesId: "m1", season: 1, episode: 1 };
    harness.server.ancestorsOf.e1 = ["lib-1"];
    harness.server.accountId = "user-2";
    const second = await harness.manager.createConnection(authority(admin), { provider: "jellyfin", name: "Second", baseUrl: "http://media.example", allowLan: false, allowLoopback: false, username: "other", password: "pw" });
    const other = await harness.manager.attachLibrary(authority(admin), second.id, { remoteId: "lib-1" });
    const watch = async (position: number) => {
      harness.server.accountId = "user-2";
      assert.equal((await api(harness.base, `/api/remote-libraries/${other.id}/items/e1/state`, { method: "PATCH", body: { position, duration: 1000 } })).status, 200);
      harness.server.accountId = "user-1";
    };
    const stored = () => (Object.values(harness.store.userData(ADA).remoteMedia ?? {}) as Array<{ title?: { id: string } }>).map((record) => record.title?.id);
    await watch(10);
    assert.deepEqual(stored(), ["tt0000001"]);
    assert.equal((await title.apply({ token: await title.token(), id: "0" })).status, 200);
    assert.deepEqual(stored(), ["tt0090605"]);
    await watch(20);
    assert.deepEqual(stored(), ["tt0090605"]);
  });
});

test("a new title leaves the rest of a record alone, its days until it is dropped too", async () => {
  await withMatching(async (harness, title) => {
    await api(harness.base, `${title.at}/state`, { method: "PATCH", body: { position: 40, duration: 100, mediaSourceId: "v1" } });
    const orphanedAt = "2026-12-01T00:00:00.000Z";
    await harness.store.update((state) => {
      const map = state.userData![ADA]!.remoteMedia as Record<string, Record<string, unknown>>;
      for (const key of Object.keys(map)) map[key] = { ...map[key], orphanedAt };
    });
    await title.apply({ token: await title.token(), id: "0" });
    const record = Object.values(harness.store.userData(ADA).remoteMedia ?? {})[0] as Record<string, unknown>;
    assert.deepEqual([record.name, record.position, record.orphanedAt], ["Aliens", 40, orphanedAt]);
  });
});

test("the name and the ids that arrive one after the other are both waited for", async () => {
  const [old, next] = [{ name: "Alien", providerIds: { imdb: "tt0078748" } }, { name: "Aliens", providerIds: { imdb: "tt0090605" } }];
  for (const half of [{ name: old.name, providerIds: next.providerIds }, { name: next.name, providerIds: {} }]) {
    await withMatching(async (harness, title) => {
      harness.server.detailOf.m1 = { ...movie("m1"), ...old };
      const token = await title.token();
      harness.server.onApply = () => {
        let reads = 0;
        Object.defineProperty(harness.server.detailOf, "m1", { configurable: true, get: () => ({ ...movie("m1"), ...(++reads > 2 ? next : half) }) });
      };
      assert.deepEqual(await (await title.apply({ token, id: "0" })).json(), { outcome: "changed", itemId: "m1", name: "Aliens" });
    });
  }
});

test("one title of a server changes at a time, whatever the change is", async () => {
  await withMatching(async (harness, title) => {
    const token = await title.token();
    const deletion = await (await api(harness.base, `${title.at}/deletion`, { method: "POST", user: BOB })).json() as { token: string };
    let entered!: () => void;
    let go!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    harness.server.nudge = { op: "applyMatch", wait: new Promise<void>((resolve) => { go = resolve; }), entered };
    const first = title.apply({ token, id: "0" });
    await started;
    assert.equal((await api(harness.base, `${title.at}/delete`, { method: "POST", user: BOB, body: { token: deletion.token } })).status, 429);
    go();
    assert.equal((await first).status, 200);
    assert.deepEqual(harness.server.deleted, []);
  });
});

test("a refresh is asked for once and forgets what was held", async () => {
  await withMatching(async (harness, title) => {
    await api(harness.base, title.at, { user: BOB });
    const answer = await api(harness.base, `${title.at}/refresh`, { method: "POST", user: BOB });
    assert.deepEqual([answer.status, await answer.json(), harness.server.refreshed], [202, { outcome: "requested" }, ["m1"]]);
    harness.server.detailOf.m1 = movie("m1", "Alien, with a description");
    const read = await (await api(harness.base, title.at, { user: BOB })).json() as { item: { name: string } };
    assert.equal(read.item.name, "Alien, with a description");
    harness.server.detailOf.m1 = { ...movie("m1"), type: "folder" };
    assert.equal((await api(harness.base, `${title.at}/refresh`, { method: "POST", user: BOB })).status, 400);
  });
});

const LOCAL = "lib_0000000a";
const ARCHIVE = "lib_0000000b";
const TITLE_FILES: Array<[string, string, number]> = [["m1", "Alien (1979)/Alien.mkv", 11], ["m2", "Heat (1995)/Heat.mkv", 12], ["m3", "Loose.mkv", 13], ["m4", "Ronin/Ronin.mkv", 14]];
const LINK = { libraryId: LOCAL, folders: [{ remote: "/srv/films", local: "", seen: "" }] };
const placed = (itemId: string, path: string, size: number, over: Partial<PlacedFile> = {}): PlacedFile => ({ itemId, type: "movie", path: `/srv/films/${path}`, size, sourceId: `${itemId}-v`, ...over });
const unit = (key: string, files: string[], kind: TitleUnit["kind"] = "movie"): TitleUnit => ({ key: `${LOCAL}/${key}`, relative: key, kind, sampleFiles: files.map((file) => `${LOCAL}/${file}`) });

/** The same four films on the server and in a local library, linked, with Bob in charge of both. */
const withMoves = (run: (harness: Harness, title: { send(action: "placement" | "move" | "rename", body?: unknown, over?: { user?: string; item?: string }): Promise<Response>; paths: string[] }) => Promise<void>, options: { linked?: boolean; provider?: MediaServerKind } = {}) =>
  withHarness(async (harness) => {
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { allowChanges: true });
    await harness.store.update((state) => {
      state.remoteLibraries![0]!.roleOverrides = { [BOB]: "library-manager" };
      if (options.linked !== false) state.remoteLibraries![0]!.folderLink = LINK;
      state.libraries = [LOCAL, ARCHIVE].map((id) => ({ id, name: id, root: `${harness.local.dir}/${id}`, type: "movie", enabled: true, visibleTo: [BOB], roleOverrides: { [BOB]: "library-manager" } })) as never;
    });
    for (const [id, file, size] of TITLE_FILES) {
      addFilm(harness, id);
      harness.server.files.push(placed(id, file, size));
      harness.local.files.push({ relative: `${LOCAL}/${file}`, size });
      harness.local.units.push(unit(file.includes("/") ? path.posix.dirname(file) : file, [file]));
    }
    await run(harness, {
      paths: [`${LOCAL}/Alien (1979)`],
      send: (action, body, { user = BOB, item = "m1" } = {}) => api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/${item}/${action}`, { method: "POST", user, ...(body === undefined ? {} : { body }) }),
    });
  }, options.provider === undefined ? {} : { provider: options.provider });

test("an administrator links two libraries only when their files agree, and no client reads the server's paths", async () => {
  await withMoves(async (harness, title) => {
    const at = `/api/remote-libraries/${harness.libraryId}/folder-link`;
    const link = (libraryId: unknown, user?: string) => api(harness.base, at, { method: "PUT", body: { libraryId }, ...(user ? { user } : {}) });
    assert.deepEqual(await keyOf(await title.send("placement")), [403, "err.remoteChangeNotAllowed"], "without a link nothing can be moved");
    assert.equal((await link(LOCAL, BOB)).status, 403);
    assert.deepEqual(await keyOf(await link(ARCHIVE)), [409, "err.remoteLinkMismatch"]);
    const linked = await link(LOCAL);
    const body = await linked.text();
    assert.equal(linked.status, 200);
    assert.equal(JSON.parse(body).linkedLibraryId, LOCAL);
    const everywhere = [body, await (await api(harness.base, "/api/remote-libraries", { user: BOB })).text(), await (await title.send("placement")).text(), await (await api(harness.base, "/api/media-servers/export")).text()];
    for (const answer of everywhere) assert.equal(answer.includes("/srv/films"), false, answer);
    assert.equal(everywhere[1]!.includes("inked"), false);
    assert.equal((await link(null)).status, 200);
    assert.equal(harness.store.remoteLibraries()[0]!.folderLink, undefined);
  }, { linked: false });
});

test("moving is offered only to an account that manages the files on both sides", async () => {
  await withMoves(async (harness, title) => {
    const offered = async () => {
      const { capabilities } = await (await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1`, { user: BOB })).json() as { capabilities: Record<string, boolean> };
      const { libraries } = await (await api(harness.base, "/api/remote-libraries", { user: BOB })).json() as { libraries: Array<{ capabilities: Record<string, boolean> }> };
      assert.deepEqual([libraries[0]!.capabilities.move, libraries[0]!.capabilities.rename], [capabilities.move, capabilities.rename]);
      return [capabilities.move, capabilities.rename, (await title.send("placement")).status];
    };
    assert.deepEqual(await offered(), [true, true, 200]);
    const [local, remote] = [harness.store.libraries()[0]!, harness.store.remoteLibraries()[0]!];
    const with_ = (change: (state: { libraries: Array<Record<string, unknown>>; remoteLibraries: Array<Record<string, unknown>> }) => void) => harness.store.update((state) => { change(state as never); });
    const cases: Array<[string, () => Promise<void>]> = [
      ["no right in the local library", () => with_((state) => { state.libraries[0]!.roleOverrides = {}; })],
      ["the local library is read-only", () => with_((state) => { state.libraries[0]!.readOnly = true; })],
      ["the local library is off", () => with_((state) => { state.libraries[0]!.enabled = false; })],
      ["no right in the remote library", () => with_((state) => { state.remoteLibraries[0]!.roleOverrides = {}; })],
      ["the local library is gone", () => with_((state) => { state.libraries.shift(); })],
    ];
    for (const [why, take] of cases) {
      await take();
      assert.deepEqual(await offered(), [false, false, 403], why);
      await with_((state) => { state.libraries = [local, ...state.libraries.filter(({ id }) => id !== LOCAL)] as never; state.remoteLibraries[0] = remote as never; });
    }
    await harness.manager.patchConnection(authority(admin), harness.connectionId, { allowChanges: false });
    assert.deepEqual(await offered(), [false, false, 403], "the connection is only for reading");
  });
});

test("the preview names the folder of a film, a loose film by its file, and refuses what does not fit", async () => {
  await withMoves(async (harness, title) => {
    const shown = async (item: string) => {
      const response = await title.send("placement", undefined, { item });
      return response.status === 200 ? await response.json() : (await keyOf(response))[1];
    };
    const common = { type: "movie", server: "Media", library: "Films", rename: true, sees: [LOCAL] };
    harness.local.files.push({ relative: `${LOCAL}/Alien (1979)/Making of.mkv`, size: 3 });
    assert.deepEqual(await shown("m1"), { ...common, name: harness.server.detailOf.m1!.name, paths: [`${LOCAL}/Alien (1979)`], folder: true, others: 1 });
    assert.deepEqual(await shown("m3"), { ...common, name: harness.server.detailOf.m3!.name, paths: [`${LOCAL}/Loose.mkv`], folder: false, others: 0 });
    const heat = { ...common, name: harness.server.detailOf.m2!.name };
    harness.local.files.push({ relative: `${LOCAL}/Heat (1995)/Extras/Making of.mkv`, size: 4 });
    harness.local.units = harness.local.units.map((known, index) => index === 1 ? unit("Heat (1995)/Heat.mkv", ["Heat (1995)/Heat.mkv"]) : known);
    assert.deepEqual(await shown("m2"), { ...heat, paths: [`${LOCAL}/Heat (1995)`], folder: true, others: 1 }, "the extras go along");
    harness.local.files.push({ relative: `${LOCAL}/Heat (1995)/Another film/Another film.mkv`, size: 5 });
    assert.deepEqual(await shown("m2"), { ...heat, paths: [`${LOCAL}/Heat (1995)/Heat.mkv`], folder: false, others: 0 }, "another film does not");
    harness.local.files[1]!.size = 99;
    assert.equal(await shown("m2"), "err.remoteMoveFiles", "another file under the same name");
    harness.local.units = [unit("Ronin", ["Ronin/Ronin.mkv"], "series")];
    assert.equal(await shown("m4"), "err.remoteMoveUnclear");
    harness.local.units = [{ ...unit("", ["Ronin/Ronin.mkv"]), key: LOCAL }];
    assert.equal(await shown("m4"), "err.remoteMoveUnclear", "the title is the whole library");
  });
});

test("a move runs in the local queue, tells the server, and carries every account's records to the new id", async () => {
  await withMoves(async (harness, title) => {
    const state = (item: string) => `/api/remote-libraries/${harness.libraryId}/items/${item}/state`;
    await api(harness.base, state("m1"), { method: "PATCH", user: BOB, body: { position: 40, duration: 100, mediaSourceId: "v1", favorite: true, rating: 9 } });
    await api(harness.base, state("m1"), { method: "PATCH", body: { watched: true } });

    const target = `${LOCAL}/Kids`;
    assert.deepEqual(await keyOf(await title.send("move", { paths: [`${LOCAL}/Heat (1995)`], target })), [409, "err.remoteMoveChanged"]);
    const queued = await title.send("move", { paths: title.paths, target });
    assert.deepEqual([queued.status, await queued.json()], [202, { id: "job-1" }]);
    const { remoteMove, ...operation } = harness.local.jobs[0]!.operation as Extract<LibraryOp, { op: "move" }>;
    assert.deepEqual(operation, { op: "move", items: title.paths, target, ownerUserId: BOB });
    assert.equal(harness.moves.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1"]) }), true);
    assert.deepEqual(await keyOf(await title.send("move", { paths: title.paths, target })), [409, "err.remoteMoveWaiting"], "once is enough");
    assert.deepEqual(await keyOf(await title.send("placement")), [409, "err.remoteMoveWaiting"]);
    assert.deepEqual(harness.server.asked, [], "nothing is said before the files are there");

    await harness.local.finish([{ path: title.paths[0]!, to: `${target}/Alien (1979)` }]);
    assert.equal(await harness.local.pass(), 0);
    assert.deepEqual(harness.server.asked, [{ paths: ["/srv/films/Kids/Alien (1979)"], gone: false }, { paths: ["/srv/films/Alien (1979)"], gone: true }], "the new place comes first");
    assert.equal(harness.server.searchedIn.length, 0);
    assert.ok(await harness.local.pass() > 60_000, "the server takes a minute");
    assert.ok(harness.store.userData(BOB).remoteMedia, "not found yet, nothing changes");

    harness.server.files[0] = placed("n1", "Kids/Alien (1979)/Alien.mkv", 11);
    harness.server.detailOf.n1 = { ...harness.server.detailOf.m1!, id: "n1" };
    harness.server.ancestorsOf.n1 = ["lib-1"];
    delete harness.server.detailOf.m1;
    await harness.local.pass();
    const bobs = await (await api(harness.base, state("n1"), { user: BOB })).json() as Record<string, unknown>;
    assert.deepEqual([bobs.position, bobs.favorite, bobs.rating, bobs.watched], [40, true, 9, false]);
    assert.equal(((await (await api(harness.base, state("n1"))).json()) as { watched: boolean }).watched, true);
    assert.equal(harness.local.settled, 1);
    assert.equal(harness.local.timers.length, 0, "nothing more to do");
    assert.equal(harness.moves.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1"]) }), false);
    assert.equal(remoteMove === undefined, false);
  });
});

test("a title moved into a library nested in the linked one keeps its records", async () => {
  await withMoves(async (harness, title) => {
    await harness.store.update((state) => { state.libraries![1]!.root = `${harness.local.dir}/${LOCAL}/Kids`; });
    const state = (item: string) => `/api/remote-libraries/${harness.libraryId}/items/${item}/state`;
    await api(harness.base, state("m1"), { method: "PATCH", user: BOB, body: { favorite: true } });
    const { sees } = await (await title.send("placement")).json() as { sees: string[] };
    assert.deepEqual(sees, [LOCAL, ARCHIVE], "the server looks into the nested library too");

    assert.equal((await title.send("move", { paths: title.paths, target: ARCHIVE })).status, 202);
    await harness.local.finish([{ path: title.paths[0]!, to: `${ARCHIVE}/Alien (1979)` }]);
    await harness.local.pass();
    assert.deepEqual(harness.server.asked.map(({ paths }) => paths), [["/srv/films/Kids/Alien (1979)"], ["/srv/films/Alien (1979)"]]);
    harness.server.files[0] = placed("n1", "Kids/Alien (1979)/Alien.mkv", 11);
    harness.server.detailOf.n1 = { ...harness.server.detailOf.m1!, id: "n1" };
    harness.server.ancestorsOf.n1 = ["lib-1"];
    delete harness.server.detailOf.m1;
    await harness.local.pass();
    assert.equal((await (await api(harness.base, state("n1"), { user: BOB })).json() as { favorite: boolean }).favorite, true);
  });
});

test("a title that is being moved is not identified", async () => {
  await withMoves(async (harness, title) => {
    harness.server.matches = [{ name: "Aliens", ids: { Imdb: "tt0090605" } }];
    const at = `/api/remote-libraries/${harness.libraryId}/items/m1`;
    const search = await api(harness.base, `${at}/matches`, { method: "POST", user: BOB, body: { title: "Aliens" } });
    const { token } = await search.json() as { token: string };
    assert.equal((await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` })).status, 202);
    assert.deepEqual(await keyOf(await api(harness.base, `${at}/match`, { method: "POST", user: BOB, body: { token, id: "0" } })), [409, "err.remoteMoveWaiting"]);
    assert.deepEqual(harness.server.applied, []);
  });
});

test("a rename keeps the extension of a loose film, and refuses a name it already has", async () => {
  await withMoves(async (harness, title) => {
    const paths = [`${LOCAL}/Loose.mkv`];
    assert.deepEqual(await keyOf(await title.send("rename", { paths, name: "Loose.mkv" }, { item: "m3" })), [400, "err.remoteMoveSameName"]);
    assert.deepEqual(await keyOf(await title.send("rename", { paths, name: "a/b" }, { item: "m3" })), [400, "err.unusableName"]);
    assert.equal((await title.send("rename", { paths, name: "Tight" }, { item: "m3" })).status, 202);
    const { items, names } = harness.local.jobs[0]!.operation as Extract<LibraryOp, { op: "rename" }>;
    assert.deepEqual([items, names], [paths, { [paths[0]!]: "Tight.mkv" }]);
    await harness.local.finish([{ path: paths[0]!, to: `${LOCAL}/Tight.mkv` }]);
    await harness.local.pass();
    assert.deepEqual(harness.server.asked.map(({ paths: told }) => told), [["/srv/films/Tight.mkv"], ["/srv/films/Loose.mkv"]]);
  });
});

test("a title in use, a busy file and a right taken away while waiting stop a move", async () => {
  await withMoves(async (harness, title) => {
    const move = () => title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    harness.inUse.add("m1");
    assert.deepEqual(await keyOf(await move()), [409, "err.remoteDeleteInUse"]);
    harness.inUse.clear();
    harness.local.busy = true;
    assert.deepEqual(await keyOf(await move()), [409, "err.pathBusy"]);
    harness.local.busy = false;
    assert.deepEqual(await keyOf(await title.send("move", { paths: title.paths, target: LOCAL })), [400, "err.sameFolder"]);
    await harness.store.update((state) => { state.libraries![1]!.roleOverrides = {}; });
    assert.equal((await title.send("move", { paths: title.paths, target: ARCHIVE })).status, 403, "the destination is somebody else's");
    assert.equal(harness.local.jobs.length, 0);

    assert.equal((await move()).status, 202);
    const { remoteMove } = harness.local.jobs[0]!.operation as { remoteMove: string };
    harness.moves.assertMayRun(remoteMove);
    harness.inUse.add("m1");
    assert.equal(harness.moves.waits(remoteMove), true);
    await harness.store.update((state) => { state.remoteLibraries![0]!.roleOverrides = {}; });
    assert.throws(() => harness.moves.assertMayRun(remoteMove));
    await harness.local.finish([{ path: title.paths[0]!, ok: false }]);
    assert.equal(harness.moves.waits(remoteMove), false, "a job that moved nothing leaves nothing behind");
    assert.deepEqual(harness.server.asked, []);
  });
});

test("a restart in the middle finishes the move, and one that never reached the queue is forgotten", async () => {
  await withMoves(async (harness, title) => {
    await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/state`, { method: "PATCH", user: BOB, body: { favorite: true } });
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: `${LOCAL}/Kids/Alien (1979)` }]);
    await harness.moves.stop();
    harness.local.timers.length = 0;

    const after = harness.local.again();
    await after.load();
    await after.start();
    harness.local.timers.pop()!.work();
    await after.followUp();
    assert.equal(harness.server.asked.length, 2);
    await after.stop();

    harness.local.jobs.length = 0;
    await writeFile(path.join(harness.local.dir, "remote-moves.json"), JSON.stringify({ version: 1, moves: [{ id: "lost", provider: "jellyfin", serverId: "server-1", files: [{ file: { itemId: "m2" }, key: "x" }] }] }));
    const later = harness.local.again();
    await later.load();
    const held = { provider: "jellyfin" as const, serverId: "server-1", itemIds: new Set(["m2"]) };
    assert.equal(later.holds(held), true);
    await later.start();
    assert.equal(later.holds(held), false);
  });
});

test("a server that does not answer is asked again later, and in the end for the whole library", async () => {
  await withMoves(async (harness, title) => {
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: `${LOCAL}/Kids/Alien (1979)` }]);
    harness.server.errors.lookAgain = new MediaServerError("unavailable", "down");
    await harness.local.pass();
    delete harness.server.errors.lookAgain;
    assert.equal(await harness.local.pass() > 0, true);
    assert.equal(harness.server.asked.length, 2);
    for (let look = 0; look < 3; look += 1) await harness.local.pass();
    assert.deepEqual(harness.server.asked.at(-1), { paths: ["/srv/films/Alien (1979)"], gone: true, whole: true });
    let waited = 0;
    for (let look = 0; look < 60 && harness.local.timers.length; look += 1) waited += await harness.local.pass();
    assert.equal(harness.local.timers.length, 0, "it gives up");
    assert.ok(waited > 6 * 24 * 3_600_000 && waited < 9 * 24 * 3_600_000, String(waited));
  });
});

test("Plex: an unknown title has to be found under the same number twice before records follow it", async () => {
  await withMoves(async (harness, title) => {
    harness.server.files = harness.server.files.map((file) => ({ ...file, guid: `local://${file.itemId}` }));
    await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/m1/state`, { method: "PATCH", user: BOB, body: { favorite: true } });
    const keys = () => Object.values(harness.store.userData(BOB).remoteMedia ?? {}).map((row) => (row as { itemId: string }).itemId);
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: `${LOCAL}/Kids/Alien (1979)` }]);
    await harness.local.pass();
    harness.server.files[0] = placed("n1", "Kids/Alien (1979)/Alien.mkv", 11, { guid: "local://n1" });
    await harness.local.pass();
    assert.deepEqual(keys(), ["m1"]);
    harness.server.files[0] = placed("n2", "Kids/Alien (1979)/Alien.mkv", 11, { guid: "plex://movie/1" });
    await harness.local.pass();
    assert.deepEqual(keys(), ["m1"], "Plex changed its mind");
    await harness.local.pass();
    assert.deepEqual(keys(), ["n2"]);
  }, { provider: "plex" });
});

test("a whole series takes its seasons and episodes along; one moved episode leaves the series alone", async () => {
  const episode = (itemId: string, number: number, show: string, file: string): PlacedFile => placed(itemId, file, 20 + number, { type: "episode", number: `1x${number}`, seasonId: `${show}-s1`, seriesId: show });
  for (const whole of [true, false]) {
    await withMoves(async (harness, title) => {
      const show: ProviderItem = { ...harness.server.detailOf.m1!, id: "show", name: "Show", type: "series" };
      harness.server.detailOf.show = show;
      harness.server.detailOf.new = { ...show, id: "new" };
      harness.server.detailOf.e1 = { ...show, id: "e1", type: "episode", seriesId: "show", season: 1, episode: 1 };
      for (const id of ["show", "e1"]) harness.server.ancestorsOf[id] = ["lib-1"];
      harness.server.files = [episode("e1", 1, "show", "Show/1.mkv"), episode("e2", 2, "show", "Show/2.mkv")];
      harness.local.files = [1, 2].map((number) => ({ relative: `${LOCAL}/Show/${number}.mkv`, size: 20 + number }));
      harness.local.units = [unit("Show", ["Show/1.mkv", "Show/2.mkv"], "series")];
      await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/e1/state`, { method: "PATCH", user: BOB, body: { position: 10, duration: 100, final: true } });
      for (const item of ["show", "e1"]) await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/${item}/state`, { method: "PATCH", user: BOB, body: { favorite: true } });
      const from = whole ? `${LOCAL}/Show` : `${LOCAL}/Show/1.mkv`;
      const sent = await title.send("move", { paths: [from], target: `${LOCAL}/Kids` }, { item: whole ? "show" : "e1" });
      assert.equal(sent.status, 202, await sent.clone().text());
      await harness.local.finish([{ path: from, to: `${LOCAL}/Kids/${path.posix.basename(from)}` }]);
      await harness.local.pass();
      // The server still lists the old place of the first episode under the new series.
      harness.server.files = whole ? [episode("f1", 1, "new", "Kids/Show/1.mkv"), episode("e1", 1, "new", "Show/1.mkv")] : [episode("f1", 1, "kids", "Kids/1.mkv")];
      await harness.local.pass();
      const rows = Object.values(harness.store.userData(BOB).remoteMedia ?? {}) as Array<{ itemId: string; series?: { id?: string } }>;
      assert.deepEqual(rows.map((row) => [row.itemId, row.series?.id]).sort(), whole ? [["f1", "new"], ["new", "new"]] : [["f1", "kids"], ["show", "show"]]);
      assert.equal(harness.local.timers.length, whole ? 1 : 0, "the other episode of the series is still awaited");
      if (!whole) return;
      harness.server.files.push(episode("f2", 2, "new", "Kids/Show/2.mkv"));
      await harness.local.pass();
      assert.equal(harness.moves.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["show", "e2", "new"]) }), false);
      assert.deepEqual(harness.server.refreshed, [], "the server is given a while");
      assert.equal(harness.server.hints.at(-1)!.reread, true, "and is asked to read a show it lists without episodes");
      harness.server.files = [];
      harness.server.errors.refreshItem = new MediaServerError("forbidden", "no", 403);
      await harness.local.pass();
      assert.deepEqual([harness.server.refreshed, harness.local.timers.length], [["new"], 0], "it lost the episodes of the show, and is asked once");
    });
  }
});

const bobsRows = (harness: Harness) => Object.values(harness.store.userData(BOB).remoteMedia ?? {}).map((row) => (row as { itemId: string }).itemId).sort();
const star = (harness: Harness, item: string) =>
  api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/${item}/state`, { method: "PATCH", user: BOB, body: { favorite: true } });

test("a job that failed after its files arrived is followed up; one that runs again is waited for", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    const [from, to] = [title.paths[0]!, `${LOCAL}/Kids/Alien (1979)`];
    const held = () => harness.moves.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1"]) });
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    harness.local.onDisk.add(from);
    harness.local.retried = true;
    await harness.local.finish([{ path: from, ok: false }]);
    assert.deepEqual([held(), harness.local.timers.length], [true, 0], "the next start tries again");
    harness.local.onDisk = new Set([to]);
    await harness.local.finish([{ path: from, ok: false }]);
    await harness.local.pass();
    assert.deepEqual(harness.server.asked.map(({ paths }) => paths), [["/srv/films/Kids/Alien (1979)"], ["/srv/films/Alien (1979)"]]);
    harness.server.files[0] = placed("n1", "Kids/Alien (1979)/Alien.mkv", 11);
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["n1"]);
  });
});

test("nothing comes to a place another title has just left, and a file of another size is not taken for it", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await star(harness, "m3");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    const loose = [`${LOCAL}/Loose.mkv`];
    const into = () => title.send("move", { paths: loose, target: title.paths[0] }, { item: "m3" });
    await harness.local.finish([{ path: title.paths[0]!, to: `${LOCAL}/Kids/Alien (1979)` }]);
    assert.deepEqual(await keyOf(await into()), [409, "err.remoteMovePlaceHeld"], "the server does not know yet");
    await harness.local.pass();
    harness.server.files[0] = placed("old", "Kids/Alien (1979)/Alien.mkv", 999);
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["m1", "m3"]);
    harness.server.files[0] = placed("n1", "Kids/Alien (1979)/Alien.mkv", 11);
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["m3", "n1"]);
    assert.equal((await into()).status, 202);
  });
});

test("nothing comes to the place of a title whose job still waits in the queue", async () => {
  await withMoves(async (harness, title) => {
    assert.equal((await title.send("rename", { paths: [`${LOCAL}/Loose.mkv`], name: "Tight" }, { item: "m3" })).status, 202);
    harness.server.files.push(placed("m5", "Other.mkv", 15));
    harness.local.files.push({ relative: `${LOCAL}/Other.mkv`, size: 15 });
    harness.local.units = [...harness.local.units, unit("Other.mkv", ["Other.mkv"])];
    addFilm(harness, "m5");
    const rename = (name: string) => title.send("rename", { paths: [`${LOCAL}/Other.mkv`], name }, { item: "m5" });
    assert.deepEqual(await keyOf(await rename("Loose")), [409, "err.remoteMovePlaceHeld"]);
    assert.equal((await rename("Free")).status, 202);
  });
});

test("a title put back by hand is looked for where it was", async () => {
  await withMoves(async (harness, title) => {
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: `${LOCAL}/Kids/Alien (1979)` }]);
    await harness.local.pass();
    harness.server.files[0] = placed("m1", "Elsewhere/Alien.mkv", 11);
    await harness.local.pass();
    harness.local.onDisk = new Set([`${LOCAL}/Alien (1979)/Alien.mkv`]);
    harness.server.files[0] = placed("m1", "Alien (1979)/Alien.mkv", 11);
    await harness.local.pass();
    assert.ok(harness.server.asked.some(({ paths, gone }) => !gone && paths.includes("/srv/films/Alien (1979)")), "the server is asked about the old place");
    await harness.local.pass();
    assert.deepEqual([harness.local.timers.length, (await title.send("placement")).status], [0, 200]);
  });
});

test("when only some files of a film moved before the queue stopped, the rest is waited for", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m3");
    harness.server.files.push(placed("m3", "Loose 4K.mkv", 33, { sourceId: "m3-4k" }));
    harness.local.files.push({ relative: `${LOCAL}/Loose 4K.mkv`, size: 33 });
    harness.local.units = harness.local.units.map((known, index) => index === 2 ? unit("Loose.mkv", ["Loose.mkv", "Loose 4K.mkv"]) : known);
    const paths = [`${LOCAL}/Loose.mkv`, `${LOCAL}/Loose 4K.mkv`];
    const sent = await title.send("move", { paths, target: `${LOCAL}/Kids` }, { item: "m3" });
    assert.equal(sent.status, 202, await sent.clone().text());
    const [first, second] = paths.map((from) => ({ path: from, to: from.replace(LOCAL, `${LOCAL}/Kids`) }));
    harness.local.retried = true;
    harness.local.onDisk.add(first!.to);
    await harness.local.finish([{ path: first!.path, ok: false }]);
    assert.equal(harness.local.timers.length, 0);
    harness.local.retried = false;
    await harness.local.finish([first!, second!]);
    await harness.local.pass();
    assert.deepEqual(harness.server.asked[0]!.paths, ["/srv/films/Kids/Loose.mkv", "/srv/films/Kids/Loose 4K.mkv"]);
  });
});

test("a series put into the folder of another one gives it no favourite of its own", async () => {
  const episode = (itemId: string, number: number, show: string, file: string): PlacedFile => placed(itemId, file, 20 + number, { type: "episode", number: `1x${number}`, seasonId: `${show}-s1`, seriesId: show });
  await withMoves(async (harness, title) => {
    for (const id of ["show", "other"]) {
      harness.server.detailOf[id] = { ...harness.server.detailOf.m1!, id, name: id, type: "series" };
      harness.server.ancestorsOf[id] = ["lib-1"];
    }
    harness.server.detailOf.e1 = { ...harness.server.detailOf.show!, id: "e1", type: "episode", seriesId: "show", season: 1, episode: 1 };
    harness.server.ancestorsOf.e1 = ["lib-1"];
    harness.server.files = [episode("e1", 1, "show", "Show/1.mkv"), episode("o1", 9, "other", "Other/9.mkv")];
    harness.local.files = [{ relative: `${LOCAL}/Show/1.mkv`, size: 21 }];
    harness.local.units = [unit("Show", ["Show/1.mkv"], "series")];
    await api(harness.base, `/api/remote-libraries/${harness.libraryId}/items/e1/state`, { method: "PATCH", user: BOB, body: { position: 10, duration: 100, final: true } });
    for (const item of ["show", "e1"]) await star(harness, item);
    assert.equal((await title.send("move", { paths: [`${LOCAL}/Show`], target: `${LOCAL}/Other` }, { item: "show" })).status, 202);
    await harness.local.finish([{ path: `${LOCAL}/Show`, to: `${LOCAL}/Other/Show` }]);
    await harness.local.pass();
    harness.server.files[0] = episode("f1", 1, "other", "Other/Show/1.mkv");
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["f1", "show"]);
    await harness.local.pass();
    assert.deepEqual(harness.server.refreshed, [], "its episodes are listed");
    assert.equal(harness.local.timers.length, 0);
  });
});

test("a series in the folder of another one that gets a new name gives it no favourite either", async () => {
  const episode = (itemId: string, number: number, show: string, file: string): PlacedFile => placed(itemId, file, 20 + number, { type: "episode", number: `1x${number}`, seasonId: `${show}-s1`, seriesId: show });
  for (const into of ["Other", "Box", "Out"]) await withMoves(async (harness, title) => {
    for (const id of ["show", "other2"]) harness.server.detailOf[id] = { ...harness.server.detailOf.m1!, id, name: id, type: "series" };
    harness.server.ancestorsOf.show = ["lib-1"];
    harness.server.files = [episode("e1", 1, "show", "Show/1.mkv")];
    harness.local.files = [{ relative: `${LOCAL}/Show/1.mkv`, size: 21 }];
    harness.local.units = [unit("Show", ["Show/1.mkv"], "series")];
    await star(harness, "show");
    assert.equal((await title.send("move", { paths: [`${LOCAL}/Show`], target: `${LOCAL}/${into}` }, { item: "show" })).status, 202);
    await harness.local.finish([{ path: `${LOCAL}/Show`, to: `${LOCAL}/${into}/Show` }]);
    if (into === "Out") await harness.moves.relocated(`${LOCAL}/Out/Show/1.mkv`, `${LOCAL}/Out (2001)/Show/1.mkv`);
    else await harness.moves.relocated(`${LOCAL}/${into}`, `${LOCAL}/${into} (2001)`);
    await harness.local.pass();
    // Elsewhere it is a series of its own, also when only its files were moved on, and all follows.
    harness.server.files = [episode("f1", 1, "other2", `${into} (2001)/Show/1.mkv`), ...(into === "Other" ? [episode("o9", 9, "other2", "Other (2001)/9.mkv")] : [])];
    for (let look = 0; look < 3 && harness.local.timers.length; look += 1) await harness.local.pass();
    assert.deepEqual(bobsRows(harness), [into === "Other" ? "show" : "other2"]);
  });
});

test("another film of the moved folder keeps its records, and counts when it is being played", async () => {
  await withMoves(async (harness, title) => {
    harness.local.files.push({ relative: `${LOCAL}/Alien (1979)/Alien 4K.mkv`, size: 41 }, { relative: `${LOCAL}/Alien (1979)/Extras/Making of.mkv`, size: 5 });
    harness.server.files.push(placed("m1b", "Alien (1979)/Alien 4K.mkv", 41));
    addFilm(harness, "m1b");
    await star(harness, "m1b");
    harness.inUse.add("m1b");
    const move = () => title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    assert.deepEqual(await keyOf(await move()), [409, "err.remoteDeleteInUse"]);
    harness.inUse.clear();
    assert.equal((await move()).status, 202);
    await harness.local.finish([{ path: title.paths[0]!, to: `${LOCAL}/Kids/Alien (1979)` }]);
    await harness.local.pass();
    harness.server.files = [placed("n1", "Kids/Alien (1979)/Alien.mkv", 11), placed("n1b", "Kids/Alien (1979)/Alien 4K.mkv", 41)];
    await harness.local.pass();
    assert.deepEqual([bobsRows(harness), harness.local.timers.length], [["n1b"], 0]);
  });
});

test("a link taken off while the job runs does not lose the title", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.store.update((state) => { delete state.remoteLibraries![0]!.folderLink; });
    await harness.local.finish([{ path: title.paths[0]!, to: `${LOCAL}/Kids/Alien (1979)` }]);
    await harness.local.pass();
    harness.server.files[0] = placed("n1", "Kids/Alien (1979)/Alien.mkv", 11);
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["n1"]);
  });
});

const movedTo = `${LOCAL}/Kids/Alien (1979)`;
const lookOut = async (harness: Harness, looks = 6) => { for (let look = 0; look < looks && harness.local.timers.length; look += 1) await harness.local.pass(); };

test("a title that is moved on before the server showed it is looked for at its last place", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    await harness.local.pass();
    await harness.local.pass();
    harness.server.asked.length = 0;
    // The folder it lies in gets another name, then the title itself moves in the local library.
    await harness.moves.relocated(`${LOCAL}/Kids`, `${LOCAL}/Children`);
    await harness.moves.relocated(`${LOCAL}/Heat (1995)`, `${LOCAL}/Else`);
    await harness.moves.relocated(`${LOCAL}/Children/Alien (1979)`, `${LOCAL}/Old/Alien (1979)`);
    const after = harness.local.again();
    await after.load();
    assert.equal(after.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1"]) }), true, "a restart knows of it");
    await harness.local.pass();
    const [came, gone] = harness.server.asked;
    assert.deepEqual([came!.gone, came!.paths], [false, ["/srv/films/Children", "/srv/films/Old/Alien (1979)"]], "only what is there now");
    assert.deepEqual([gone!.gone, gone!.paths.includes("/srv/films/Children/Alien (1979)"), gone!.paths.includes("/srv/films/Alien (1979)")], [true, true, true]);
    harness.server.files = [placed("n1", "Old/Alien (1979)/Alien.mkv", 11)];
    await lookOut(harness);
    assert.deepEqual([bobsRows(harness), harness.local.timers.length], [["n1"], 0]);
  });
});

test("a title put into a folder that moves later goes along with it", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m3");
    assert.equal((await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` })).status, 202);
    const first = harness.local.jobs[0]!;
    assert.equal((await title.send("move", { paths: [`${LOCAL}/Loose.mkv`], target: title.paths[0] }, { item: "m3" })).status, 202);
    await harness.local.finish([{ path: `${LOCAL}/Loose.mkv`, to: `${LOCAL}/Alien (1979)/Loose.mkv` }]);
    await harness.moves.relocated(title.paths[0]!, movedTo);
    await harness.moves.finished({ id: first.id, results: [{ ok: true, path: title.paths[0]!, to: movedTo }] } as OpsState, first.operation);
    harness.server.files = [placed("n1", "Kids/Alien (1979)/Alien.mkv", 11), placed("n3", "Kids/Alien (1979)/Loose.mkv", 13)];
    await lookOut(harness);
    assert.deepEqual([bobsRows(harness), harness.local.timers.length], [["n3"], 0]);
  });
});

test("a title moved out of the server's sight is not waited for, and one moved during a look is not taken at its old place", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    await harness.local.pass();
    harness.server.files = [placed("n1", "Kids/Alien (1979)/Alien.mkv", 11)];
    let release = () => undefined as void;
    let entered = () => undefined as void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    harness.server.nudge = { op: "findPlaced", wait: new Promise<void>((resolve) => { release = resolve; }), entered };
    const look = harness.local.pass();
    await inside;
    await harness.moves.relocated(movedTo, `${LOCAL}/Old/Alien (1979)`);
    harness.server.nudge = undefined;
    release();
    await look;
    assert.deepEqual(bobsRows(harness), ["m1"], "that place is empty by now");
    harness.server.files = [placed("n2", "Old/Alien (1979)/Alien.mkv", 11)];
    await lookOut(harness, 2);
    assert.deepEqual([bobsRows(harness), harness.local.timers.length], [["n2"], 0]);
  });
  await withMoves(async (harness, title) => {
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    await harness.moves.relocated(movedTo, `${ARCHIVE}/Alien (1979)`);
    assert.equal(harness.moves.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1"]) }), false);
    await lookOut(harness, 1);
    assert.deepEqual([harness.server.asked.map(({ paths }) => paths.length), harness.local.timers.length], [[0, 2], 0], "the server hears that it left");
  });
});

test("files that move on while the records are being written are followed under the new ids", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    await harness.local.pass();
    harness.server.files = [placed("n1", "Kids/Alien (1979)/Alien.mkv", 11)];
    harness.local.carried = async () => {
      delete harness.local.carried;
      await harness.moves.relocated(movedTo, `${LOCAL}/Old/Alien (1979)`);
    };
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["n1"]);
    assert.equal(harness.moves.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["n1"]) }), true);
    harness.server.files = [placed("n2", "Old/Alien (1979)/Alien.mkv", 11)];
    await lookOut(harness);
    assert.deepEqual([bobsRows(harness), harness.local.timers.length], [["n2"], 0]);
  });
});

test("an episode is not taken for the other one in its file, which the server shows first", async () => {
  await withMoves(async (harness, title) => {
    const episode = (itemId: string, folder: string, number: string): PlacedFile => placed(itemId, `${folder}/Show 1-2.mkv`, 21, { type: "episode", number, seasonId: "s1", seriesId: "show" });
    harness.server.detailOf.show = { ...harness.server.detailOf.m1!, id: "show", name: "Show", type: "series" };
    harness.server.ancestorsOf.show = ["lib-1"];
    for (const id of ["e1", "e2"]) addFilm(harness, id);
    harness.server.files = [episode("e1", "Show", "1x1"), episode("e2", "Show", "1x2")];
    harness.local.files = [{ relative: `${LOCAL}/Show/Show 1-2.mkv`, size: 21 }];
    harness.local.units = [unit("Show", ["Show/Show 1-2.mkv"], "series")];
    await star(harness, "e1");
    assert.equal((await title.send("move", { paths: [`${LOCAL}/Show`], target: `${LOCAL}/Kids` }, { item: "show" })).status, 202);
    await harness.local.finish([{ path: `${LOCAL}/Show`, to: `${LOCAL}/Kids/Show` }]);
    await harness.local.pass();
    harness.server.files = [episode("n2", "Kids/Show", "1x2")];
    for (let looks = 0; looks < 3; looks += 1) await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["e1"]);
    harness.server.files.push(episode("n1", "Kids/Show", "1x1"));
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["n1"]);
  });
});

test("files that move on while the server is being asked are asked about again", async () => {
  /** Runs one look and moves the files on in the middle of the named request. */
  const during = async (harness: Harness, op: string, from: string, to: string) => {
    let release = () => undefined as void;
    let entered = () => undefined as void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    harness.server.nudge = { op, wait: new Promise<void>((resolve) => { release = resolve; }), entered };
    const look = harness.local.pass();
    await inside;
    await harness.moves.relocated(from, to);
    harness.server.nudge = undefined;
    release();
    await look;
  };
  await withMoves(async (harness, title) => {
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    await during(harness, "lookAgain", movedTo, `${LOCAL}/Old/Alien (1979)`);
    harness.server.asked.length = 0;
    await harness.local.pass();
    assert.deepEqual(harness.server.asked[0], { paths: ["/srv/films/Old/Alien (1979)"], gone: false });
  });
  await withMoves(async (harness, title) => {
    const episode = (itemId: string, show: string, file: string): PlacedFile => placed(itemId, file, 21, { type: "episode", number: "1x1", seasonId: `${show}-s1`, seriesId: show });
    for (const id of ["show", "new"]) harness.server.detailOf[id] = { ...harness.server.detailOf.m1!, id, name: "Show", type: "series" };
    harness.server.ancestorsOf.show = ["lib-1"];
    harness.server.files = [episode("e1", "show", "Show/1.mkv")];
    harness.local.files = [{ relative: `${LOCAL}/Show/1.mkv`, size: 21 }];
    harness.local.units = [unit("Show", ["Show/1.mkv"], "series")];
    await star(harness, "show");
    assert.equal((await title.send("move", { paths: [`${LOCAL}/Show`], target: `${LOCAL}/Kids` }, { item: "show" })).status, 202);
    await harness.local.finish([{ path: `${LOCAL}/Show`, to: `${LOCAL}/Kids/Show` }]);
    await harness.local.pass();
    harness.server.files = [episode("f1", "new", "Kids/Show/1.mkv")];
    await during(harness, "placement", `${LOCAL}/Kids/Show`, `${LOCAL}/Old/Show`);
    assert.deepEqual(bobsRows(harness), ["show"], "that id is on its way out");
  });
});

test("a move by hand right after one of this app is followed, though a scan knows only where the files began", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    await harness.local.pass();
    harness.server.asked.length = 0;
    harness.local.onDisk = new Set([`${movedTo}/Alien.mkv`]);
    await harness.moves.relocated(title.paths[0]!, movedTo);
    await harness.local.pass();
    assert.deepEqual(harness.server.asked, [], "the same move told again changes nothing");
    harness.local.onDisk = new Set([`${LOCAL}/Old/Alien (1979)/Alien.mkv`]);
    await harness.moves.relocated(title.paths[0]!, `${LOCAL}/Old/Alien (1979)`);
    harness.server.files = [placed("n1", "Old/Alien (1979)/Alien.mkv", 11)];
    await lookOut(harness, 3);
    assert.deepEqual([bobsRows(harness), harness.local.timers.length], [["n1"], 0]);
    assert.deepEqual(harness.server.asked.map(({ paths }) => paths), [["/srv/films/Old/Alien (1979)"], ["/srv/films/Alien (1979)", "/srv/films/Kids/Alien (1979)"]]);
  });
});

test("a list written before the title's own places were kept still follows it, and a disk that fails stops no move", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    await harness.local.pass();
    await harness.moves.stop();
    harness.local.timers.length = 0;
    const file = path.join(harness.local.dir, "remote-moves.json");
    const state = JSON.parse(await readFile(file, "utf8")) as { moves: Array<{ moved: { own?: unknown } }> };
    assert.ok(state.moves[0]!.moved.own);
    delete state.moves[0]!.moved.own;
    await writeFile(file, JSON.stringify(state));
    const after = harness.local.again();
    await after.load();
    await after.start();
    harness.local.onDisk.has = () => { throw new Error("EIO"); };
    await after.relocated(title.paths[0]!, `${LOCAL}/Nowhere`);
    harness.local.onDisk = new Set();
    await after.relocated(movedTo, `${LOCAL}/Old/Alien (1979)`);
    harness.server.asked.length = 0;
    harness.local.timers.pop()!.work();
    await after.followUp();
    assert.deepEqual(harness.server.asked[0], { paths: ["/srv/films/Old/Alien (1979)"], gone: false });
    await after.stop();
  });
});

test("a title that comes back is awaited as if it had just moved, and is followed further", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    harness.server.files = [];
    let waited = 0;
    while (waited < 5 * 24 * 3_600_000) waited += await harness.local.pass();
    harness.server.asked.length = 0;
    await harness.moves.relocated(movedTo, title.paths[0]!);
    await harness.local.pass();
    assert.deepEqual(harness.server.asked, [{ paths: ["/srv/films/Alien (1979)"], gone: false }, { paths: ["/srv/films/Kids/Alien (1979)"], gone: true }], "it did not leave the place it is at");
    for (waited = 0; waited < 5 * 24 * 3_600_000;) waited += await harness.local.pass();
    assert.equal(harness.moves.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1"]) }), true, "the week began again");
  });
  await withMoves(async (harness, title) => {
    await star(harness, "m1");
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    for (let look = 0; look < 9; look += 1) await harness.local.pass();
    harness.local.onDisk = new Set([`${LOCAL}/Alien (1979)/Alien.mkv`]);
    harness.server.files = [];
    await harness.local.pass();
    // The wait is counted from the clock, which may tick between the two readings.
    assert.deepEqual([Math.round(await harness.local.pass() / 1_000), harness.local.timers.at(-1)!.ms <= 15_000], [62, true], "put back by hand it is looked for often again");
    harness.local.onDisk = new Set([`${LOCAL}/Alien/Alien.mkv`]);
    await harness.moves.relocated(title.paths[0]!, `${LOCAL}/Alien`);
    harness.server.files = [placed("n1", "Alien/Alien.mkv", 11)];
    await lookOut(harness, 3);
    assert.deepEqual(bobsRows(harness), ["n1"]);
  });
});

test("a series put back by hand is told by its folder, however many episodes it has", async () => {
  await withMoves(async (harness, title) => {
    const episode = (itemId: string, number: number, show: string, file: string): PlacedFile => placed(itemId, file, 20 + number, { type: "episode", number: `1x${number}`, seasonId: `${show}-s1`, seriesId: show });
    harness.server.detailOf.show = { ...harness.server.detailOf.m1!, id: "show", name: "Show", type: "series" };
    harness.server.ancestorsOf.show = ["lib-1"];
    const numbers = Array.from({ length: 250 }, (_, index) => index + 1);
    harness.server.files = numbers.map((number) => episode(`e${number}`, number, "show", `Show/${number}.mkv`));
    harness.local.files = numbers.map((number) => ({ relative: `${LOCAL}/Show/${number}.mkv`, size: 20 + number }));
    harness.local.units = [unit("Show", numbers.map((number) => `Show/${number}.mkv`), "series")];
    await star(harness, "show");
    assert.equal((await title.send("move", { paths: [`${LOCAL}/Show`], target: `${LOCAL}/Kids` }, { item: "show" })).status, 202);
    const inUse = (id: string) => { harness.inUse.clear(); harness.inUse.add(id); return harness.moves.waits((harness.local.jobs[0]!.operation as { remoteMove: string }).remoteMove); };
    assert.deepEqual(["show", "show-s1", "e7", "m2"].map(inUse), [true, true, true, false], "the show and its seasons move too");
    await harness.local.finish([{ path: `${LOCAL}/Show`, to: `${LOCAL}/Kids/Show` }]);
    await harness.local.pass();
    harness.server.files = [];
    harness.local.onDisk = new Set(numbers.map((number) => `${LOCAL}/Show/${number}.mkv`));
    harness.server.asked.length = 0;
    await harness.local.pass();
    assert.ok(harness.server.asked.every(({ paths }) => paths.length <= 2), "the folders, not the files");
    assert.deepEqual(harness.server.asked[0], { paths: ["/srv/films/Kids/Show", "/srv/films/Show"], gone: false });
    harness.server.detailOf.new = { ...harness.server.detailOf.show!, id: "new" };
    harness.server.files = numbers.map((number) => episode(`f${number}`, number, "new", `Show/${number}.mkv`));
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["new"]);
  });
});

test("a rename that the next start finishes is followed; one that is given up is forgotten", async () => {
  for (const finishes of [true, false]) await withMoves(async (harness, title) => {
    await star(harness, "m1");
    const held = (moves: MediaServerMoves) => moves.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1"]) });
    const renamed = `${LOCAL}/Alien`;
    assert.equal((await title.send("rename", { paths: title.paths, name: "Alien" })).status, 202);
    harness.local.onDisk = new Set(title.paths);
    harness.local.renamePending = true;
    await harness.local.finish([{ path: title.paths[0]!, ok: false }]);
    assert.deepEqual([held(harness.moves), harness.local.timers.length], [true, 0]);
    await harness.moves.stop();
    harness.local.jobs.length = 0;

    const after = harness.local.again();
    await after.load();
    await after.start();
    assert.equal(held(after), true, "as long as the record is there");
    await after.relocated(`${LOCAL}/Heat (1995)`, `${LOCAL}/Heat`);
    assert.equal(harness.local.timers.length, 0, "another rename says nothing about it");
    if (finishes) await after.relocated(title.paths[0]!, renamed);
    harness.local.renamePending = false;
    await after.start();
    assert.deepEqual([held(after), harness.local.timers.length], [finishes, finishes ? 1 : 0]);
    await after.stop();
  });
});

test("a job that ends while the list of moves cannot be read is noted at the next start", async () => {
  await withMoves(async (harness, title) => {
    assert.equal((await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` })).status, 202);
    await harness.moves.stop();
    const file = path.join(harness.local.dir, "remote-moves.json");
    const kept = await readFile(file, "utf8");
    // A folder in its place: nobody can read it, root included.
    await rm(file);
    await mkdir(file);
    const { operation, id } = harness.local.jobs[0]!;
    const job = { id, results: [{ ok: true, path: title.paths[0]!, to: movedTo }] } as OpsState;
    const blind = harness.local.again();
    await blind.load();
    await assert.rejects(blind.finished(job, operation), "the queue keeps the job for another go");
    await blind.finished(job, { op: "move", items: [], target: LOCAL });
    await rm(file, { recursive: true });
    await writeFile(file, kept);
    const after = harness.local.again();
    await after.load();
    await after.finished(job, operation);
    harness.local.jobs.length = 0;
    await after.start();
    assert.equal(after.holds({ provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1"]) }), true);
    await after.stop();
  });
});

test("a film with several versions waits for all of them for a while", async () => {
  await withMoves(async (harness, title) => {
    await star(harness, "m3");
    harness.server.files.push(placed("m3", "Loose 4K.mkv", 33, { sourceId: "m3-4k" }));
    harness.local.files.push({ relative: `${LOCAL}/Loose 4K.mkv`, size: 33 });
    harness.local.units = harness.local.units.map((known, index) => index === 2 ? unit("Loose.mkv", ["Loose.mkv", "Loose 4K.mkv"]) : known);
    const paths = [`${LOCAL}/Loose.mkv`, `${LOCAL}/Loose 4K.mkv`];
    await title.send("move", { paths, target: `${LOCAL}/Kids` }, { item: "m3" });
    await harness.local.finish(paths.map((from) => ({ path: from, to: from.replace(LOCAL, `${LOCAL}/Kids`) })));
    await harness.local.pass();
    harness.server.files = [placed("n3", "Kids/Loose.mkv", 13)];
    await harness.local.pass();
    assert.deepEqual(bobsRows(harness), ["m3"], "the other version may bring another number");
    await lookOut(harness, 7);
    assert.deepEqual(bobsRows(harness), ["n3"], "but not for ever");
  });
});

test("Plex: a shutdown while the first place is being told ends without a pause", async () => {
  await withMoves(async (harness, title) => {
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: movedTo }]);
    harness.local.sleeping = new Promise(() => undefined);
    let release = () => undefined as void;
    let entered = () => undefined as void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    harness.server.nudge = { op: "lookAgain", wait: new Promise<void>((resolve) => { release = resolve; }), entered };
    harness.local.timers.pop()!.work();
    await inside;
    const stopped = harness.moves.stop().then(() => "stopped");
    release();
    assert.equal(await Promise.race([stopped, new Promise((resolve) => { setTimeout(resolve, 2_000, "still waiting").unref(); })]), "stopped");
  }, { provider: "plex" });
});

test("Plex: a shutdown does not wait out the pause between the new place and the old one", async () => {
  await withMoves(async (harness, title) => {
    await title.send("move", { paths: title.paths, target: `${LOCAL}/Kids` });
    await harness.local.finish([{ path: title.paths[0]!, to: `${LOCAL}/Kids/Alien (1979)` }]);
    harness.local.sleeping = new Promise(() => undefined);
    harness.local.timers.pop()!.work();
    while (!harness.server.asked.length) await new Promise((resolve) => setTimeout(resolve, 1));
    await harness.moves.stop();
    assert.deepEqual(harness.server.asked.map(({ gone }) => gone), [false], "the next start asks for both again");
  }, { provider: "plex" });
});
