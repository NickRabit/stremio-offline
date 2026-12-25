import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { configureClientAddresses } from "../client-address.js";
import { issueAddonInstallation, rememberAddonInstallation, revealAddonInstallation, resolveAddonInstallation } from "../addon-installation.js";
import { AirPlayAccess } from "../airplay-access.js";
import { createSession, hashPassword, parseCookies, readSession, SESSION_COOKIE, sessionUserId, verifyPassword, type SessionInfo } from "../auth.js";
import { AddonUseRegistry } from "../addon-use.js";
import { DeviceRegistry, secretTag as deviceSecretTag } from "../devices.js";
import { DownloadQueue, type DownloadJob } from "../downloads.js";
import { messageKeyOf } from "../errors.js";
import type { LibraryRecord } from "../libraries.js";
import type { MediaConnectionRecord, RemoteLibraryRecord } from "../media-server-types.js";
import { MediaResources, type DeviceDownloadTicket, type ResourceOwner } from "../media-resources.js";
import { profileAttempts } from "../profile-attempts.js";
import { Revocations, type ActiveTransfer, type RevocationQueue } from "../revocation.js";
import { roleMiddleware } from "../roles.js";
import { defaultInstanceSettings, Store, type State } from "../store.js";
import { hashRecoveryCode, totpAt, totpCounter } from "../totp.js";
import type { AddonRecord } from "../types.js";
import { emptyUserData, findUser, findUserById, newUserPermissions, PASSWORD_MIN, publicUser, USERNAME_MIN, type UserData, type UserRecord } from "../users.js";
import { registerAuthRoutes } from "./auth.js";
import type { RouteContext } from "./context.js";
import { registerAccountRolesRoutes } from "./account-roles.js";
import { registerUsersRoutes, type UsersDeps } from "./users.js";

const ADA = "usr_00000001";
const BOB = "usr_00000002";
const CAROL = "usr_00000003";
const DANA = "usr_00000004";
const LIBRARY = "lib_d10ad10a";

const factorRecord = (secret: string, lastStep: number, recovery: string[] = []): NonNullable<UserRecord["twoFactor"]> => ({
  enabledAt: "2026-01-01T00:00:00.000Z",
  apps: [{
    id: "tfa_00000001",
    name: "",
    secret,
    addedAt: "2026-01-01T00:00:00.000Z",
    lastStep,
  }],
  recovery,
});

/** A record shaped the way the store keeps one. The hash and the secret are fake: only the
 *  tests that sign in need a password that verifies. */
const account = (over: Partial<UserRecord> & Pick<UserRecord, "id" | "username">): UserRecord => ({
  passwordHash: "scrypt$aa$bb",
  secret: `secret-${over.id}`,
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: newUserPermissions(),
  permissionsVersion: 0,
  ...over,
});

const admin = account({ id: ADA, username: "ada", role: "admin", permissions: { downloadToLibrary: true, downloadToDevice: true } });
const bob = account({ id: BOB, username: "bob" });
const carol = account({ id: CAROL, username: "carol" });

const library = (root: string, visibleTo?: string[]): LibraryRecord => ({
  id: LIBRARY, name: "Downloads", type: "mixed", root, enabled: true, order: 0,
  addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false,
  ...(visibleTo ? { visibleTo } : {}),
});

const addon = (key: string, allowedUsers?: string[]): AddonRecord => ({
  key, manifestUrl: `https://${key}.example/manifest.json`, role: "both", enabled: true, globalSearch: true,
  addedAt: "2026-01-01T00:00:00.000Z", manifest: { id: key, name: `Addon ${key}`, version: "1.0.0" },
  downloadSettings: { movie: { subfolder: "", layout: "flat" }, series: { subfolder: "", layout: "flat" } },
  ...(allowedUsers ? { allowedUsers } : {}),
});

const job = (id: string, ownerUserId: string, over: Partial<DownloadJob> = {}): DownloadJob => ({
  id, title: id, status: "paused", pauseReason: "user", target: "", received: 0, speed: 0,
  ownerUserId, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

interface Harness {
  base: string;
  /** The throwaway directory the state and the download files live in. */
  dir: string;
  store: Store;
  /** The queue's own view of its jobs, whichever queue the harness built. */
  jobs(): Array<{ id: string; status: string; pauseReason?: string; ownerUserId?: string }>;
  paused: string[];
  removed: string[];
  resources: MediaResources;
  activeMedia: Set<ActiveTransfer>;
  deviceTickets: Map<string, DeviceDownloadTicket>;
  stoppedPlayback: string[];
  stoppedUsers: string[];
  permissionChanges: number;
  trackerForgotten: string[];
  trackerDisconnects: string[];
  lists: Map<string, { ownerId: string; name: string }>;
  /** How many writes are waiting for `releaseWrites`, so a test can interleave two of them. */
  pendingWrites(): number;
  holdWrites(): void;
  releaseWrites(): void;
  close(): Promise<void>;
}

/**
 * The routes take everything they need from the context, so the app here is a real express
 * instance with the same state the server passes in: a real store and a real revocation
 * sweep over throwaway paths. Only the queue can be swapped, because a route test needs to
 * hold its jobs still.
 */
const mount = async (options: {
  users?: UserRecord[];
  userData?: Record<string, UserData>;
  libraries?: (dir: string) => LibraryRecord[];
  roles?: unknown[];
  addons?: AddonRecord[];
  connections?: MediaConnectionRecord[];
  remoteLibraries?: RemoteLibraryRecord[];
  jobs?: DownloadJob[];
  /** A real queue, so the file a cancelled job leaves behind can be looked at. */
  realQueue?: boolean;
  files?: (dir: string) => Promise<void>;
  lists?: Record<string, { ownerId: string; name: string }>;
  trackers?: Record<string, Array<{ provider: "trakt"; serviceUserName: string; state: "ok" | "needs-sign-in" | "limit" }>>;
  devices?: DeviceRegistry;
  addonUse?: AddonUseRegistry;
} = {}): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-users-"));
  const users = options.users ?? [admin];
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: options.addons ?? [],
    settings: defaultInstanceSettings(),
    defaultsInstalled: true,
    users,
    userData: options.userData ?? Object.fromEntries(users.map((entry) => [entry.id, emptyUserData()])),
    libraries: options.libraries?.(dir) ?? [],
    ...(options.roles ? { roles: options.roles } : {}),
    mediaConnections: options.connections ?? [],
    remoteLibraries: options.remoteLibraries ?? [],
  }));
  if (options.files) await options.files(dir);
  const store = new Store(dir, dir);
  await store.load();
  const managedLists = new Map(Object.entries(options.lists ?? {}));

  // Mirrors the two status filters `DownloadQueue` applies: a pause reaches work that is
  // running, a cancel drops everything that is not finished.
  const jobs = options.jobs ?? [];
  const paused: string[] = [];
  const removed: string[] = [];
  let permissionChanges = 0;
  const trackerForgotten: string[] = [];
  const trackerDisconnects: string[] = [];
  const fakeQueue: RevocationQueue = {
    ownerOf: (candidate) => candidate.ownerUserId,
    pauseMatching: async (match) => {
      const hit = jobs.filter((candidate) => ["queued", "waiting", "checking", "downloading"].includes(candidate.status) && match(candidate));
      for (const candidate of hit) { candidate.status = "paused"; candidate.pauseReason = "permission"; paused.push(candidate.id); }
      return hit.length;
    },
    removeMatching: async (match) => {
      const hit = jobs.filter((candidate) => candidate.status !== "completed" && match(candidate));
      for (const candidate of hit) { jobs.splice(jobs.indexOf(candidate), 1); removed.push(candidate.id); }
      return hit.length;
    },
  };
  let real: DownloadQueue | undefined;
  let queue: RevocationQueue = fakeQueue;
  if (options.realQueue) {
    await mkdir(path.join(dir, "queue"), { recursive: true });
    await writeFile(path.join(dir, "queue", "downloads.json"), JSON.stringify(jobs));
    real = new DownloadQueue(() => 1, () => 1, path.join(dir, "queue"), path.join(dir, "downloads"), {
      retryDelay: () => 60_000,
      libraries: () => store.libraries(),
    });
    await real.load();
    queue = real;
  }

  const resources = new MediaResources();
  const activeMedia = new Set<ActiveTransfer>();
  const deviceTickets = new Map<string, DeviceDownloadTicket>();
  const playbackOwners = new Map<string, { owner: ResourceOwner; resourceId: string }>();
  const stoppedPlayback: string[] = [];
  const stoppedUsers: string[] = [];
  const revocations = new Revocations({
    source: {
      users: () => store.users(),
      addons: () => store.addons(),
      libraries: () => store.libraries(),
      mediaConnections: () => store.mediaConnections(),
      remoteLibraries: () => store.remoteLibraries(),
    },
    resources,
    airplay: new AirPlayAccess(resources),
    playbackOwners,
    activeMedia,
    deviceTickets,
    stopPlayback: async (id) => { stoppedPlayback.push(id); },
    queue,
  });

  // A write can be held, so two requests can both reach their mutator before either runs.
  const write = store.update.bind(store);
  let held: Array<() => void> = [];
  let holding = false;
  (store as unknown as { update(mutate: (state: State) => void): Promise<void> }).update = (mutate) => {
    if (!holding) return write(mutate);
    return new Promise<void>((resolve, reject) => {
      held.push(() => { void write(mutate).then(resolve, reject); });
    });
  };

  const currentSession = (req: express.Request): SessionInfo | undefined => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const id = sessionUserId(token);
    const user = id ? findUserById(store.users(), id) : undefined;
    if (!user || user.disabled) return undefined;
    const info = readSession(user.secret, token);
    if (!info || info.userId !== user.id) return undefined;
    return user.revoked?.[info.sid] ? undefined : info;
  };
  /** A cookie names the caller; without one the header does, so a test can act as any
   *  account without signing in first. Nobody named means the administrator. */
  const currentUser = (req: express.Request): UserRecord | undefined => {
    const session = currentSession(req);
    if (session) return findUserById(store.users(), session.userId);
    if (parseCookies(req.headers.cookie)[SESSION_COOKIE] !== undefined) return undefined;
    return findUserById(store.users(), req.header("x-user") ?? ADA);
  };
  const ctx: RouteContext = {
    store,
    needsSetup: () => !store.users().length,
    currentSession,
    currentUser,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: (userId) => {
      stoppedUsers.push(userId);
      return revocations.stopUserSessions(userId);
    },
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    ...(options.devices ? { devices: options.devices } : {}),
    ...(options.addonUse ? { addonUse: options.addonUse } : {}),
  };
  const deps: UsersDeps = {
    ...ctx,
    deleteUserAccess: (userId) => revocations.deleteUser(userId),
    permissionsChanged: async (before, after) => {
      permissionChanges += 1;
      if ((after.child && !before.child) || (after.disabled && !before.disabled)) trackerForgotten.push(after.id);
      await revocations.permissionsChanged(before, after);
    },
    listOwner: (listId) => managedLists.get(listId)?.ownerId,
    listName: (listId) => managedLists.get(listId)?.name,
    trackerSummary: (userId) => options.trackers?.[userId] ?? [],
    trackerDisconnect: async (userId) => { trackerDisconnects.push(userId); },
  };

  const app = express();
  // Requests name their source through `x-forwarded-for`, as behind a trusted proxy.
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  app.use(express.json());
  // The real order: the role gate first, so the accounts API is administrator-only here too.
  app.use("/api", roleMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const user = currentUser(req);
      return user ? { child: Boolean(user.child), catalogue: Boolean(user.catalogue) } : undefined;
    },
  }));
  registerUsersRoutes(app, deps);
  registerAccountRolesRoutes(app, deps);
  registerAuthRoutes(app, ctx);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  return {
    base: `http://127.0.0.1:${port}`,
    dir,
    store,
    jobs: () => (real ? real.list() : jobs),
    paused, removed, resources, activeMedia, deviceTickets, stoppedPlayback, stoppedUsers,
    trackerForgotten, trackerDisconnects,
    lists: managedLists,
    get permissionChanges() { return permissionChanges; },
    pendingWrites: () => held.length,
    holdWrites: () => { holding = true; },
    releaseWrites: () => { const waiting = held; held = []; for (const run of waiting) run(); },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (real) await real.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
};

const api = (base: string, pathname: string, init: { method?: string; body?: unknown; user?: string; cookie?: string } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.user ? { "x-user": init.user } : {}),
      ...(init.cookie ? { cookie: `${SESSION_COOKIE}=${init.cookie}` } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const keyOf = async (response: Response) => ((await response.json()) as { messageKey?: string }).messageKey;

const deviceEntryFor = (user: UserRecord) => ({
  secretTag: deviceSecretTag(user.secret),
  expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  addedAt: Date.now(),
});

const exists = (file: string) => access(file).then(() => true, () => false);

const connection = (): MediaConnectionRecord => ({
  id: "mconn_00000000000000000000000000000001", provider: "jellyfin", name: "Media",
  baseUrl: "http://media.example", allowLan: false, allowLoopback: false, serverId: "server-1",
  accountId: "user-1", enabled: true, generation: 0, secretRef: "msecret_00000000000000000000000000000001",
  addedAt: "2026-01-01T00:00:00.000Z",
});

const remoteLibrary = (allowedUsers: string[]): RemoteLibraryRecord => ({
  id: "rlib_00000000000000000000000000000001", connectionId: "mconn_00000000000000000000000000000001",
  remoteId: "lib-1", name: "Movies", type: "movie", enabled: true, order: 0, allowedUsers,
  showOnHome: true, showInContinueWatching: true,
});

test("GET /api/users lists every account with its grants and none of its secrets", async (t) => {
  const factorSecret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const recoveryHash = "a".repeat(64);
  const bobWithFactor = {
    ...bob,
    twoFactor: factorRecord(factorSecret, 1, [recoveryHash]),
  };
  const harness = await mount({
    users: [admin, bobWithFactor],
    libraries: (dir) => [library(path.join(dir, "downloads"), [BOB])],
    addons: [addon("alpha", [BOB])],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/users");
  assert.equal(response.status, 200);
  const body = await response.json() as Array<Record<string, unknown>>;
  assert.deepEqual(body.map((entry) => entry.username), ["ada", "bob"]);
  assert.deepEqual(body[1], {
    id: BOB, username: "bob", role: "user", disabled: false, mustChangePassword: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    permissions: newUserPermissions(), child: false, catalogue: false, unlock: "password", hasPin: false,
    twoFactor: true, sessionDays: 30, roleId: "viewer", libraryRoles: [],
    libraries: 1, addons: 1, remoteLibraries: 0, trackers: [],
  });
  assert.deepEqual(body[0]!.libraries, 0, "an administrator is granted nothing by a list");
  const wire = JSON.stringify(body);
  for (const secret of ["passwordHash", "secret", "revoked", "scrypt", `secret-${BOB}`, factorSecret, recoveryHash]) {
    assert.equal(wire.includes(secret), false, `${secret} must not travel`);
  }
  // Every response goes through publicUser, not just the list.
  const created = await api(harness.base, "/api/users", { method: "POST", body: { username: "carol", password: "unique-test-password" } });
  const createdBody = await created.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(createdBody).sort(), ["addons", "catalogue", "child", "createdAt", "disabled", "hasPin", "id", "libraries", "libraryRoles", "mustChangePassword", "permissions", "remoteLibraries", "role", "roleId", "sessionDays", "trackers", "twoFactor", "unlock", "username"]);
});

test("GET /api/users shows each account's remote quality override", async (t) => {
  const harness = await mount({
    users: [admin, bob],
    userData: {
      [ADA]: emptyUserData(),
      [BOB]: { ...emptyUserData(), prefs: { remoteQuality: 720 } },
    },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/users");
  assert.equal(response.status, 200);
  const rows = await response.json() as Array<Record<string, unknown>>;
  assert.equal(rows.find((row) => row.id === BOB)?.remoteQuality, 720);
  assert.equal("remoteQuality" in rows.find((row) => row.id === ADA)!, false);
});

test("an administrator sets, replaces and clears another account's remote quality", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  for (const [value, expected] of [[720, 720], ["none", "none"], [480, 480]] as const) {
    const response = await api(harness.base, `/api/users/${BOB}`, {
      method: "PATCH",
      body: { remoteQuality: value },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { remoteQuality?: unknown }).remoteQuality, expected);
    assert.equal(harness.store.prefs(BOB).remoteQuality, expected);
  }

  const listed = await (await api(harness.base, "/api/users")).json() as Array<{ id: string; remoteQuality?: unknown }>;
  assert.equal(listed.find((row) => row.id === BOB)?.remoteQuality, 480);

  const inherited = await api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH",
    body: { remoteQuality: null },
  });
  assert.equal(inherited.status, 200);
  assert.equal("remoteQuality" in (await inherited.json() as Record<string, unknown>), false);
  assert.equal(harness.store.prefs(BOB).remoteQuality, undefined);
});

test("PATCH /api/users/:id refuses invalid remote quality values before writing", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  for (const remoteQuality of ["720", "1080p", 360, 0, true]) {
    const response = await api(harness.base, `/api/users/${BOB}`, {
      method: "PATCH",
      body: { remoteQuality },
    });
    assert.equal(response.status, 400, JSON.stringify(remoteQuality));
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.remoteQualityInvalid");
  }
  assert.equal(harness.store.prefs(BOB).remoteQuality, undefined);
});

test("an administrator sets a child account's remote quality", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, child: true }] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH",
    body: { remoteQuality: 480 },
  });
  assert.equal(response.status, 200);
  assert.equal(harness.store.prefs(BOB).remoteQuality, 480);
});

test("an administrator writing remote quality is rechecked inside the store write", async (t) => {
  const secondAdmin = account({
    id: BOB, username: "bob", role: "admin",
    permissions: { downloadToLibrary: true, downloadToDevice: true },
  });
  const harness = await mount({ users: [admin, secondAdmin] });
  t.after(harness.close);
  harness.holdWrites();

  const demoting = api(harness.base, `/api/users/${ADA}`, {
    method: "PATCH",
    user: BOB,
    body: { role: "user" },
  });
  while (harness.pendingWrites() < 1) await new Promise((resolve) => setImmediate(resolve));
  const preference = api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH",
    user: ADA,
    body: { remoteQuality: 720 },
  });
  while (harness.pendingWrites() < 2) await new Promise((resolve) => setImmediate(resolve));
  harness.releaseWrites();

  assert.equal((await demoting).status, 200);
  const refused = await preference;
  assert.equal(refused.status, 403);
  assert.equal((await refused.json() as { messageKey?: string }).messageKey, "err.notAllowed");
  assert.equal(harness.store.prefs(BOB).remoteQuality, undefined);
});

test("the administrator account list shows each account's automatic subtitle timing", async (t) => {
  const harness = await mount({
    users: [admin, bob],
    userData: {
      [ADA]: emptyUserData(),
      [BOB]: { ...emptyUserData(), prefs: { subtitleAutoSync: true } },
    },
  });
  t.after(harness.close);

  const rows = await (await api(harness.base, "/api/users")).json() as Array<Record<string, unknown>>;
  assert.equal(rows.find((row) => row.id === BOB)?.subtitleAutoSync, true);
  assert.equal("subtitleAutoSync" in rows.find((row) => row.id === ADA)!, false);
});

test("an administrator turns automatic subtitle timing on and off for a child", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, child: true }] });
  t.after(harness.close);

  const enabled = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { subtitleAutoSync: true } });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json() as { subtitleAutoSync?: unknown }).subtitleAutoSync, true);
  assert.equal(harness.store.prefs(BOB).subtitleAutoSync, true);

  const disabled = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { subtitleAutoSync: false } });
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json() as { subtitleAutoSync?: unknown }).subtitleAutoSync, false);
  assert.equal(harness.store.prefs(BOB).subtitleAutoSync, false);
});

test("automatic subtitle timing refuses non-boolean values before writing", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { subtitleAutoSync: "yes" } });
  assert.equal(response.status, 400);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  assert.equal(harness.store.prefs(BOB).subtitleAutoSync, undefined);
});

test("an administrator turns styled subtitles on for a child, alone or with the timing", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, child: true }] });
  t.after(harness.close);

  const enabled = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { styledSubtitles: true } });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json() as { styledSubtitles?: unknown }).styledSubtitles, true);
  assert.equal(harness.store.prefs(BOB).styledSubtitles, true);
  assert.equal(harness.store.prefs(BOB).subtitleAutoSync, undefined);

  assert.equal((await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { styledSubtitles: false, subtitleAutoSync: true } })).status, 200);
  assert.equal(harness.store.prefs(BOB).styledSubtitles, false);
  assert.equal(harness.store.prefs(BOB).subtitleAutoSync, true);

  const refused = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { styledSubtitles: "yes" } });
  assert.equal(refused.status, 400);
  assert.equal(harness.store.prefs(BOB).styledSubtitles, false);
});

test("POST /api/users creates an account with the defaults of a new user", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/users", { method: "POST", body: { username: "Carol", password: "unique-test-password", role: "user" } });
  assert.equal(response.status, 201);
  const body = await response.json() as { id: string; username: string; role: string; permissions: unknown };
  assert.equal(body.username, "Carol", "the record keeps the spelling that was typed");
  assert.equal(body.role, "user");
  assert.deepEqual(body.permissions, newUserPermissions());
  const record = findUser(harness.store.users(), "carol")!;
  assert.equal(record.id, body.id);
  assert.equal(record.passwordHash.startsWith("scrypt$"), true);
  assert.equal(record.secret.length, 64);
  assert.equal(await verifyPassword("unique-test-password", record.passwordHash), true);
  // Empty but for the language, which is seeded from the administrator making the account:
  // nothing has been watched, queued or reordered yet.
  assert.deepEqual({ ...harness.store.userData(record.id), prefs: undefined }, { ...emptyUserData(), prefs: undefined });
  assert.equal(harness.store.users().length, 2);
});

test("the administrator account view summarizes links without token fields", async (t) => {
  const harness = await mount({
    users: [admin, bob],
    trackers: {
      [BOB]: [{ provider: "trakt", serviceUserName: "Ada", state: "ok" }],
    },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/users");
  assert.equal(response.status, 200);
  const body = await response.json() as Array<{ id: string; trackers: unknown }>;
  assert.deepEqual(body.find((user) => user.id === BOB)?.trackers, [
    { provider: "trakt", serviceUserName: "Ada", state: "ok" },
  ]);
  const wire = JSON.stringify(body);
  for (const secret of ["accessToken", "refreshToken", "secretRef"]) assert.equal(wire.includes(secret), false);
});

test("an administrator can disconnect an account's Trakt link", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}/trackers/trakt`, { method: "DELETE" });
  assert.equal(response.status, 204);
  assert.deepEqual(harness.trackerDisconnects, [BOB]);

  const unknownProvider = await api(harness.base, `/api/users/${BOB}/trackers/simkl`, { method: "DELETE" });
  assert.equal(unknownProvider.status, 400);
  assert.equal(await keyOf(unknownProvider), "err.invalidRequest");

  const unknownUser = await api(harness.base, "/api/users/usr_00000009/trackers/trakt", { method: "DELETE" });
  assert.equal(unknownUser.status, 404);
  assert.equal(await keyOf(unknownUser), "err.unknownUser");
});

test("disabling an account through the administrator route forgets its tracker account", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { disabled: true } });
  assert.equal(response.status, 200);
  assert.deepEqual(harness.trackerForgotten, [BOB]);
});

test("POST /api/users creates a child with catalogue browsing", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/users", {
    method: "POST",
    body: { username: "kid", password: "unique-test-password", role: "user", child: true, catalogue: true },
  });
  assert.equal(response.status, 201);
  const body = await response.json() as { child: boolean; catalogue: boolean };
  assert.equal(body.child, true);
  assert.equal(body.catalogue, true);
  const record = findUser(harness.store.users(), "kid")!;
  assert.equal(record.child, true);
  assert.equal(record.catalogue, true);
});

test("POST /api/users ignores catalogue browsing on a non-child account", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/users", {
    method: "POST",
    body: { username: "adult", password: "unique-test-password", role: "user", catalogue: true },
  });
  assert.equal(response.status, 201);
  const body = await response.json() as { child: boolean; catalogue: boolean };
  assert.deepEqual([body.child, body.catalogue], [false, false]);
});

test("POST /api/users ignores the retired switcher field", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/users", {
    method: "POST",
    body: { username: "Carol", password: "unique-test-password", role: "admin", switcher: true, unlock: "none" },
  });
  assert.equal(response.status, 201);
  const created = findUser(harness.store.users(), "Carol")!;
  assert.equal(created.switcher, undefined);
  assert.equal(created.unlock, undefined);
  assert.equal(created.pinHash, undefined);
  assert.deepEqual(await response.json().then((body) => {
    const view = body as { switcher?: boolean; unlock: string; hasPin: boolean };
    return ["switcher" in view, view.unlock, view.hasPin];
  }), [false, "password", false]);
});

test("POST /api/users refuses a name or a password under the bounds the model sets", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const shortName = await api(harness.base, "/api/users", { method: "POST", body: { username: "a".repeat(USERNAME_MIN - 1), password: "longenough" } });
  assert.equal(shortName.status, 400);
  assert.equal(await keyOf(shortName), "auth.usernameTooShort");
  const shortPassword = await api(harness.base, "/api/users", { method: "POST", body: { username: "a".repeat(USERNAME_MIN), password: "b".repeat(PASSWORD_MIN - 1) } });
  assert.equal(shortPassword.status, 400);
  assert.equal(await keyOf(shortPassword), "auth.passwordTooShort");
  assert.equal(harness.store.users().length, 1, "nothing was created");
});

test("a new account starts in the language the administrator is using", async (t) => {
  const harness = await mount({
    users: [admin],
    userData: { [ADA]: { ...emptyUserData(), prefs: { uiLanguage: "cs", audioLanguage: "cs", subtitleLanguage: "cs" } } },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/users", { method: "POST", body: { username: "bob", password: "unique-test-password" } });
  assert.equal(response.status, 201);
  const created = await response.json() as { id: string };
  // Left unseeded it would answer the built-in English default, and somebody on a Czech
  // install would sign in for the first time into a language nobody here chose.
  assert.equal(harness.store.prefs(created.id).uiLanguage, "cs");
  assert.equal(harness.store.prefs(created.id).audioLanguage, "cs");
  assert.equal(harness.store.prefs(created.id).subtitleLanguage, "cs");
});

test("an account creation in flight does not survive the administrator losing the role", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, role: "admin" as const }] });
  t.after(harness.close);

  // Hashing takes long enough for the gate's answer to go stale inside the request. Ada is
  // demoted while her creation is in the middle of it; without a second look at the write,
  // the request lands and mints an administrator on the authority of a role she no longer has.
  const creating = api(harness.base, "/api/users", { method: "POST", body: { username: "carol", password: "unique-test-password", role: "admin" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === ADA ? { ...user, role: "user" as const } : user);
  });

  const response = await creating;
  assert.equal(response.status, 403);
  assert.equal(await keyOf(response), "err.notAllowed");
  assert.equal(findUser(harness.store.users(), "carol"), undefined, "the account was created anyway");
});

test("a password reset in flight does not survive the administrator losing the role", async (t) => {
  const harness = await mount({ users: [admin, bob, carol] });
  t.after(harness.close);
  const before = findUserById(harness.store.users(), BOB)!.passwordHash;

  const resetting = api(harness.base, `/api/users/${BOB}/password`, { method: "PATCH", body: { password: "nastaveno-adminem" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === ADA ? { ...user, disabled: true } : user);
  });

  const response = await resetting;
  assert.equal(response.status, 403);
  assert.equal(findUserById(harness.store.users(), BOB)?.passwordHash, before, "somebody else's password was set anyway");
});

test("POST /api/users refuses a name that is taken, whatever its case", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, "/api/users", { method: "POST", body: { username: "BOB", password: "unique-test-password" } });
  assert.equal(response.status, 409);
  assert.equal(await keyOf(response), "err.usernameTaken");
  assert.equal(harness.store.users().length, 2);
});

test("the accounts API is administrator-only", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const list = await api(harness.base, "/api/users", { user: BOB });
  assert.equal(list.status, 403);
  assert.equal(await keyOf(list), "err.notAllowed");
  const removed = await api(harness.base, `/api/users/${ADA}`, { method: "DELETE", user: BOB });
  assert.equal(removed.status, 403);
  assert.equal(findUserById(harness.store.users(), ADA)?.username, "ada");
});

test("the administrator requirement can be enabled only after the actor enrols", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const refused = await api(harness.base, "/api/users/two-factor-requirement", {
    method: "PUT", body: { required: true },
  });
  assert.equal(refused.status, 409);
  assert.equal(await keyOf(refused), "err.twoFactorSelfFirst");
  const invalid = await api(harness.base, "/api/users/two-factor-requirement", {
    method: "PUT", body: { required: "yes" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(await keyOf(invalid), "err.invalidRequest");

  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === ADA ? {
      ...user,
      twoFactor: factorRecord("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", 1, ["a".repeat(64)]),
    } : user);
  });
  const enabled = await api(harness.base, "/api/users/two-factor-requirement", {
    method: "PUT", body: { required: true },
  });
  assert.equal(enabled.status, 200);
  assert.deepEqual(await enabled.json(), { required: true });
  assert.deepEqual(await (await api(harness.base, "/api/users/two-factor-requirement")).json(), { required: true });

  const disabled = await api(harness.base, "/api/users/two-factor-requirement", {
    method: "PUT", body: { required: false },
  });
  assert.deepEqual(await disabled.json(), { required: false });
  assert.equal(Object.prototype.hasOwnProperty.call(harness.store.settings(), "requireAdminTwoFactor"), false);
});

test("promoting an account leaves its grants where they are", async (t) => {
  const harness = await mount({
    users: [admin, bob, carol],
    libraries: (dir) => [library(path.join(dir, "downloads"), [BOB, CAROL])],
    addons: [addon("alpha", [BOB, CAROL])],
  });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role: "admin" } });
  assert.equal(response.status, 200);
  assert.equal(findUserById(harness.store.users(), BOB)?.role, "admin");

  // The role grants everything, so the entry grants nothing while it sits there. Taking it
  // out would be the one thing nobody can undo: what an account was granted is not written
  // down anywhere else.
  assert.deepEqual(harness.store.libraries()[0]?.visibleTo, [BOB, CAROL], "the grant lies dormant on the library");
  assert.deepEqual(harness.store.addons()[0]?.allowedUsers, [BOB, CAROL], "the grant lies dormant on the addon");
  const promoted = await response.json() as { libraries: number; addons: number };
  assert.deepEqual([promoted.libraries, promoted.addons], [0, 0], "a dormant list is not counted as a grant");
});

test("an adult marked as a child keeps its TV link, but nobody can show it", async (t) => {
  const adult: UserRecord = { ...bob };
  const token = issueAddonInstallation(adult);
  const harness = await mount({ users: [admin, adult] });
  t.after(harness.close);

  const patched = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { child: true } });
  assert.equal(patched.status, 200);
  const child = findUserById(harness.store.users(), BOB)!;
  assert.equal(resolveAddonInstallation([child], token), child, "the TV keeps working");
  assert.equal(revealAddonInstallation(child), undefined, "the administrator cannot read the adult's link");
  assert.equal(rememberAddonInstallation(child, token), false, "the next load does not seal it again");

  const back = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { child: false } });
  assert.equal(back.status, 200);
  assert.equal(revealAddonInstallation(findUserById(harness.store.users(), BOB)!), undefined);
});

test("an administrator cannot be marked as a child", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const patched = await api(harness.base, `/api/users/${ADA}`, { method: "PATCH", body: { child: true } });
  assert.equal(patched.status, 400);
  assert.equal(await keyOf(patched), "err.invalidRequest");
  assert.equal(Boolean(findUserById(harness.store.users(), ADA)?.child), false);

  const promotedChild = await api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH",
    body: { role: "admin", child: true },
  });
  assert.equal(promotedChild.status, 400);
  assert.equal(await keyOf(promotedChild), "err.invalidRequest");
  assert.equal(findUserById(harness.store.users(), BOB)?.role, "user");

  const created = await api(harness.base, "/api/users", {
    method: "POST",
    body: { username: "kid-admin", password: "unique-test-password", role: "admin", child: true },
  });
  assert.equal(created.status, 400);
  assert.equal(await keyOf(created), "err.invalidRequest");
  assert.equal(findUser(harness.store.users(), "kid-admin"), undefined);
});

test("setting child or catalogue bumps the permission version and runs the change hook", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH",
    body: { child: true, catalogue: true },
  });
  assert.equal(response.status, 200);
  const updated = findUserById(harness.store.users(), BOB)!;
  assert.equal(updated.child, true);
  assert.equal(updated.catalogue, true);
  assert.equal(updated.permissionsVersion, 1);
  assert.equal(harness.permissionChanges, 1);
});

test("clearing child clears catalogue in the same write", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, child: true, catalogue: true }] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { child: false } });
  assert.equal(response.status, 200);
  const updated = findUserById(harness.store.users(), BOB)!;
  assert.equal(updated.child, false);
  assert.equal(updated.catalogue, false);
  assert.equal(updated.permissionsVersion, 1);
  assert.equal(harness.permissionChanges, 1);
});

test("an administrator assigns only their own list as a child's Home list", async (t) => {
  const dana = account({ id: DANA, username: "dana", role: "admin", permissions: { downloadToLibrary: true, downloadToDevice: true } });
  const harness = await mount({
    users: [admin, dana, { ...bob, child: true }, carol],
    lists: {
      lst_aaaaaaaaaaaa: { ownerId: ADA, name: "Family films" },
      lst_bbbbbbbbbbbb: { ownerId: DANA, name: "Dana's films" },
    },
  });
  t.after(harness.close);

  const assigned = await api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH",
    body: { homeList: "lst_aaaaaaaaaaaa" },
  });
  assert.equal(assigned.status, 200);
  assert.deepEqual(await assigned.json() as unknown, {
    ...publicUser(findUserById(harness.store.users(), BOB)!),
    homeList: "lst_aaaaaaaaaaaa",
    homeListName: "Family films",
    roleId: "viewer",
    libraryRoles: [],
    libraries: 0,
    addons: 0,
    remoteLibraries: 0,
    trackers: [],
  });
  assert.equal(findUserById(harness.store.users(), BOB)?.permissionsVersion, 0);
  assert.equal(harness.permissionChanges, 0);

  for (const body of [
    { homeList: "lst_bbbbbbbbbbbb" },
    { homeList: "lst_cccccccccccc" },
    { homeList: 7 },
  ]) {
    const refused = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body });
    assert.equal(refused.status, 400);
    assert.equal(await keyOf(refused), "err.homeListInvalid");
  }

  const adult = await api(harness.base, `/api/users/${CAROL}`, {
    method: "PATCH",
    body: { homeList: "lst_aaaaaaaaaaaa" },
  });
  assert.equal(adult.status, 400);
  assert.equal(await keyOf(adult), "err.homeListInvalid");

  const becomesChild = await api(harness.base, `/api/users/${CAROL}`, {
    method: "PATCH",
    body: { child: true, homeList: "lst_aaaaaaaaaaaa" },
  });
  assert.equal(becomesChild.status, 200);
  assert.equal(findUserById(harness.store.users(), CAROL)?.homeList, "lst_aaaaaaaaaaaa");

  const cleared = await api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH",
    body: { homeList: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal("homeList" in (await cleared.json() as Record<string, unknown>), false);
  assert.equal(findUserById(harness.store.users(), BOB)?.homeList, undefined);
});

test("promoting a child clears both child flags", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, child: true, catalogue: true }] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role: "admin" } });
  assert.equal(response.status, 200);
  const promoted = findUserById(harness.store.users(), BOB)!;
  assert.equal(promoted.role, "admin");
  assert.equal(promoted.child, false);
  assert.equal(promoted.catalogue, false);
  assert.equal(promoted.permissionsVersion, 1);
  assert.equal(harness.permissionChanges, 1);
});

test("PATCH /api/users/:id refuses unlock none for an administrator", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${ADA}`, { method: "PATCH", body: { unlock: "none" } });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.invalidRequest");
  assert.equal(findUserById(harness.store.users(), ADA)?.unlock, undefined);
});

test("PATCH /api/users/:id refuses unlock none on an account with a factor", async (t) => {
  const factorUser = {
    ...bob,
    twoFactor: factorRecord("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", 1, ["a".repeat(64)]),
  };
  const harness = await mount({ users: [admin, factorUser, carol] });
  t.after(harness.close);

  const refused = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { unlock: "none" } });
  assert.equal(refused.status, 400);
  assert.equal(await keyOf(refused), "err.unlockNeedsSecret");
  assert.equal(findUserById(harness.store.users(), BOB)?.unlock, undefined);

  const open = await api(harness.base, `/api/users/${CAROL}`, { method: "PATCH", body: { unlock: "none" } });
  assert.equal(open.status, 200);
  assert.equal((await open.json() as { unlock: string }).unlock, "none");
});

test("promotion repairs unlock none in the same write", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, unlock: "none" }] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role: "admin" } });
  assert.equal(response.status, 200);
  const promoted = findUserById(harness.store.users(), BOB)!;
  assert.equal(promoted.role, "admin");
  assert.equal(promoted.unlock, "pin");
});

test("PATCH /api/users/:id accepts PIN unlock without a PIN and keeps the password effective", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { unlock: "pin" } });
  assert.equal(response.status, 200);
  const body = await response.json() as { unlock: string; hasPin: boolean };
  assert.deepEqual([body.unlock, body.hasPin], ["password", false]);
  assert.equal(findUserById(harness.store.users(), BOB)?.unlock, "pin");
});

test("PATCH /api/users/:id refuses password and unknown unlock methods", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  for (const unlock of ["password", "face"]) {
    const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { unlock } });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "The unlock method is none or pin.",
      messageKey: "err.invalidRequest",
    });
  }
  assert.equal(findUserById(harness.store.users(), BOB)?.unlock, undefined);
});

test("changing unlock does not bump permissionsVersion and ignores the retired switcher field", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, pinHash: await hashPassword("1234") }] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, {
    method: "PATCH", body: { switcher: true, unlock: "pin" },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { switcher?: boolean; unlock: string; hasPin: boolean };
  assert.deepEqual(["switcher" in body, body.unlock, body.hasPin], [false, "pin", true]);
  const updated = findUserById(harness.store.users(), BOB)!;
  assert.equal(updated.permissionsVersion, 0);
  assert.equal(updated.switcher, undefined);
  assert.equal(updated.unlock, "pin");
});

test("an administrator changes an account's sign-in lifetime without bumping its permissions", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);
  const secret = findUserById(harness.store.users(), BOB)!.secret;

  const seven = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { sessionDays: 7 } });
  assert.equal(seven.status, 200);
  assert.equal((await seven.json() as { sessionDays: number }).sessionDays, 7);
  const stored = findUserById(harness.store.users(), BOB)!;
  assert.equal(stored.sessionDays, 7);
  assert.equal(stored.permissionsVersion, 0);
  assert.equal(stored.secret, secret);

  const defaults = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { sessionDays: 30 } });
  assert.equal(defaults.status, 200);
  assert.equal((await defaults.json() as { sessionDays: number }).sessionDays, 30);
  assert.equal(Object.prototype.hasOwnProperty.call(findUserById(harness.store.users(), BOB), "sessionDays"), false);
  assert.equal(findUserById(harness.store.users(), BOB)?.permissionsVersion, 0);

  const invalid = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { sessionDays: 5 } });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), {
    error: "The sign-in lifetime is 1, 7, 30, 90 or 365 days, or 0 for no limit.",
    messageKey: "err.invalidRequest",
  });

  const refused = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { sessionDays: 7 }, user: BOB });
  assert.equal(refused.status, 403);
});

test("PATCH /api/users/:id/pin sets and removes a PIN and clears its attempt lock", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const set = await api(harness.base, `/api/users/${BOB}/pin`, { method: "PATCH", body: { pin: "2468" } });
  assert.equal(set.status, 200);
  const setBody = await set.json() as { hasPin: boolean };
  assert.equal(setBody.hasPin, true);
  const stored = findUserById(harness.store.users(), BOB)!;
  assert.equal(await verifyPassword("2468", stored.pinHash!), true);

  for (let count = 0; count < 10; count += 1) profileAttempts.fail(BOB);
  assert.equal(profileAttempts.pinLocked(BOB), true);
  const replaced = await api(harness.base, `/api/users/${BOB}/pin`, { method: "PATCH", body: { pin: "1357" } });
  assert.equal(replaced.status, 200);
  assert.equal(profileAttempts.pinLocked(BOB), false, "a new administrator-set PIN clears the lock");

  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === BOB ? { ...user, unlock: "pin" } : user);
  });
  const removed = await api(harness.base, `/api/users/${BOB}/pin`, { method: "PATCH", body: { pin: null } });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json() as { hasPin: boolean }).hasPin, false);
  const updated = findUserById(harness.store.users(), BOB)!;
  assert.equal(updated.pinHash, undefined);
  assert.equal(updated.unlock, "password");
  assert.equal(profileAttempts.pinLocked(BOB), false);
});

test("a promotion and a demotion leave the account with the grants it had", async (t) => {
  const harness = await mount({
    users: [admin, bob, carol],
    libraries: (dir) => [library(path.join(dir, "downloads"), [BOB, CAROL])],
    addons: [addon("alpha", [BOB, CAROL])],
  });
  t.after(harness.close);

  for (const role of ["admin", "user"]) {
    const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role } });
    assert.equal(response.status, 200);
  }

  assert.equal(findUserById(harness.store.users(), BOB)?.role, "user");
  assert.deepEqual(harness.store.libraries()[0]?.visibleTo, [BOB, CAROL], "the library grant came back with the role");
  assert.deepEqual(harness.store.addons()[0]?.allowedUsers, [BOB, CAROL], "the addon grant came back with the role");
  const rows = await (await api(harness.base, "/api/users")).json() as Array<{ id: string; libraries: number; addons: number }>;
  const back = rows.find((row) => row.id === BOB);
  assert.deepEqual([back?.libraries, back?.addons], [1, 1], "and the dashboard counts them again");
});

test("the dashboard counts remote library grants and deleting an account sweeps them", async (t) => {
  const harness = await mount({
    users: [admin, bob, carol],
    connections: [{ ...connection(), marksFrom: BOB }],
    remoteLibraries: [remoteLibrary([BOB, CAROL])],
  });
  t.after(harness.close);

  const rows = await (await api(harness.base, "/api/users")).json() as Array<{ id: string; remoteLibraries: number }>;
  assert.deepEqual(
    [rows.find((row) => row.id === BOB)?.remoteLibraries, rows.find((row) => row.id === ADA)?.remoteLibraries],
    [1, 0],
    "a remote grant is counted for its account and never for an administrator",
  );

  const removed = await api(harness.base, `/api/users/${BOB}`, { method: "DELETE" });
  assert.equal(removed.status, 204);
  assert.deepEqual(harness.store.remoteLibraries()[0]?.allowedUsers, [CAROL], "the deleted account leaves the remote grant list");
  assert.equal(harness.store.mediaConnections()[0]?.marksFrom, undefined, "and its marks are nobody's to send");
});

test("the last administrator cannot be demoted or switched off", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  for (const body of [{ role: "user" }, { disabled: true }]) {
    const response = await api(harness.base, `/api/users/${ADA}`, { method: "PATCH", body });
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal(await keyOf(response), "err.lastAdmin");
  }
  const record = findUserById(harness.store.users(), ADA)!;
  assert.equal(record.role, "admin");
  assert.equal(Boolean(record.disabled), false);
});

test("a delete that would leave the instance without an administrator is refused", async (t) => {
  // The gate would never hand a switched-off administrator a session; the route must not
  // depend on that, so the guard is asked of the state rather than of the caller.
  const harness = await mount({ users: [account({ id: ADA, username: "ada", role: "admin", disabled: true }), account({ id: BOB, username: "bob", role: "admin" })] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "DELETE" });
  assert.equal(response.status, 409);
  assert.equal(await keyOf(response), "err.lastAdmin");
  assert.equal(findUserById(harness.store.users(), BOB)?.username, "bob");
});

test("two overlapping demotions leave one administrator standing", async (t) => {
  const harness = await mount({ users: [admin, account({ id: BOB, username: "bob", role: "admin" })] });
  t.after(harness.close);
  harness.holdWrites();

  // Both requests reach their mutator before either write runs: the interleaving a check
  // before the await would let through.
  const first = api(harness.base, `/api/users/${ADA}`, { method: "PATCH", body: { role: "user" } });
  const second = api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role: "user" } });
  while (harness.pendingWrites() < 2) await new Promise((resolve) => setImmediate(resolve));
  harness.releaseWrites();
  const [one, two] = await Promise.all([first, second]);

  assert.deepEqual([one.status, two.status].sort(), [200, 409]);
  assert.equal(harness.store.users().filter((entry) => entry.role === "admin").length, 1);
});

test("PATCH /api/users/:id keeps a key the body does not name and bumps the version it changes", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role: "admin", permissions: { downloadToLibrary: true } } });
  assert.equal(response.status, 200);
  const body = await response.json() as { role: string; permissions: { downloadToLibrary: boolean; downloadToDevice: boolean }; disabled: boolean };
  assert.equal(body.role, "admin");
  assert.deepEqual(body.permissions, { downloadToLibrary: true, downloadToDevice: true }, "the key the body left out keeps its value");
  assert.equal(body.disabled, false);
  assert.equal(findUserById(harness.store.users(), BOB)?.permissionsVersion, 1);
});

test("a PATCH that names one permission leaves another a queued PATCH set", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);
  harness.holdWrites();

  // Both requests read the account before either write runs, so the second patch must not carry
  // the first one's untouched permission back over it.
  const queue = api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { permissions: { downloadToLibrary: true } } });
  while (harness.pendingWrites() < 1) await new Promise((resolve) => setImmediate(resolve));
  const device = api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { permissions: { downloadToDevice: false } } });
  while (harness.pendingWrites() < 2) await new Promise((resolve) => setImmediate(resolve));
  harness.releaseWrites();
  const [first, second] = await Promise.all([queue, device]);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const record = findUserById(harness.store.users(), BOB)!;
  assert.equal(record.permissions.downloadToLibrary, true, "a permission the second request never named was written over");
  assert.equal(record.permissions.downloadToDevice, false);
});

test("losing the right to queue pauses that account's downloads and leaves the film playing", async (t) => {
  const harness = await mount({ users: [admin, account({ id: BOB, username: "bob", permissions: { downloadToLibrary: true, downloadToDevice: true } })], jobs: [job("job-bob", BOB, { status: "downloading" })] });
  t.after(harness.close);
  const watching = { owner: { userId: BOB, sid: "sid-bob", expiresAt: Date.now() + 60_000 }, res: { destroy: () => undefined } };
  harness.activeMedia.add(watching);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { permissions: { downloadToLibrary: false } } });
  assert.equal(response.status, 200);
  assert.deepEqual(harness.paused, ["job-bob"]);
  assert.equal(harness.jobs()[0]?.pauseReason, "permission");
  assert.equal(harness.activeMedia.has(watching), true, "watching was never in question");
});

test("switching an account off ends its sessions, so switching it back on asks for the password", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, secret: "bob-secret" }] });
  t.after(harness.close);

  const off = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { disabled: true } });
  assert.equal(off.status, 200);
  const disabled = findUserById(harness.store.users(), BOB)!;
  // Refusing while the switch is down is not enough on its own: the cookie would start
  // answering again the moment somebody switched the account back on, and the device it was
  // taken away from would be back in without signing in.
  assert.notEqual(disabled.secret, "bob-secret", "the tokens it holds are still valid");
  assert.deepEqual(disabled.revoked ?? {}, {});

  const on = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { disabled: false } });
  assert.equal(on.status, 200);
  const back = findUserById(harness.store.users(), BOB)!;
  assert.equal(back.secret, disabled.secret, "switching it on again must not rotate anything else");
  assert.equal(readSession("bob-secret", createSession("bob-secret", BOB, Date.now() + 60_000, "sid-old")) !== undefined, true);
  assert.equal(readSession(back.secret, createSession("bob-secret", BOB, Date.now() + 60_000, "sid-old")), undefined,
    "a token signed with the old secret still opens the account");
});

test("an administrator's password reset ends the sessions and leaves the queue running", async (t) => {
  const harness = await mount({ users: [admin, bob], jobs: [job("job-bob", BOB, { status: "downloading" })] });
  t.after(harness.close);
  const owner = { userId: BOB, sid: "sid-bob", expiresAt: Date.now() + 60_000 };
  const open = harness.resources.add({ url: "http://alpha.test/film.mkv" }, owner, "media");

  const response = await api(harness.base, `/api/users/${BOB}/password`, { method: "PATCH", body: { password: "novy-tajny-klic" } });
  assert.equal(response.status, 200);
  assert.throws(() => harness.resources.get(open, "sid-bob", "media"), "what the account held open survived the reset");
  // A reset changes which credential opens the door and takes away no right. The account may
  // still queue, and a download to the server is not something it is holding open, so pausing
  // it would be punishing somebody for an administrator's action. Switching the account off is
  // the tool for taking the right away.
  assert.deepEqual(harness.paused, [], "the reset paused the queue");
  assert.equal(harness.jobs()[0]?.status, "downloading");
});

test("a demotion cuts what the role was granting", async (t) => {
  const harness = await mount({
    users: [admin, { ...bob, role: "admin" as const }],
    libraries: (dir) => [library(path.join(dir, "downloads"))],
    addons: [addon("alpha")],
  });
  t.after(harness.close);
  const owner = { userId: BOB, sid: "sid-bob", expiresAt: Date.now() + 60_000 };
  // Held by the role alone: nothing names this account on either the library or the addon.
  const byLibrary = harness.resources.add({ url: `file://${LIBRARY}/Film.mkv` }, owner, "media");
  const byAddon = harness.resources.add({ url: "http://alpha.test/film.mkv", addonKey: "alpha" }, owner, "media");
  let destroyed = false;
  harness.activeMedia.add({ owner, res: { destroy: () => { destroyed = true; } }, resourceId: byLibrary });

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role: "user" } });
  assert.equal(response.status, 200);
  // The counter stops the next request; this is about what is already open. Coming down from
  // administrator is the largest withdrawal there is and no counter names what it costs.
  assert.throws(() => harness.resources.get(byLibrary, "sid-bob", "media"), "the library resource the old role allowed is still open");
  assert.throws(() => harness.resources.get(byAddon, "sid-bob", "media"), "the addon resource the old role allowed is still open");
  assert.equal(destroyed, true, "the transfer already being written was left running");
});

test("a demotion leaves alone what the account was granted in its own right", async (t) => {
  const harness = await mount({
    users: [admin, { ...bob, role: "admin" as const }],
    libraries: (dir) => [library(path.join(dir, "downloads"), [BOB])],
    addons: [addon("alpha", [BOB])],
  });
  t.after(harness.close);
  const owner = { userId: BOB, sid: "sid-bob", expiresAt: Date.now() + 60_000 };
  const byLibrary = harness.resources.add({ url: `file://${LIBRARY}/Film.mkv` }, owner, "media");
  const byAddon = harness.resources.add({ url: "http://alpha.test/film.mkv", addonKey: "alpha" }, owner, "media");
  let destroyed = false;
  harness.activeMedia.add({ owner, res: { destroy: () => { destroyed = true; } }, resourceId: byLibrary });

  assert.equal((await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role: "user" } })).status, 200);
  // The sweep measures what is held against what is allowed now rather than cutting
  // everything: a library and an addon this account is named on stay its to read.
  assert.doesNotThrow(() => harness.resources.get(byLibrary, "sid-bob", "media"), "a granted library was swept away");
  assert.doesNotThrow(() => harness.resources.get(byAddon, "sid-bob", "media"), "a granted addon was swept away");
  assert.equal(destroyed, false, "a transfer the account still has the right to was destroyed");
});

test("switching an account off sweeps what it holds and keeps its history", async (t) => {
  const history = { ...emptyUserData(), watchlist: { "movie:tt1": { type: "movie", id: "tt1", name: "Film", addedAt: "2026-01-01T00:00:00.000Z" } } };
  const harness = await mount({
    users: [admin, bob],
    userData: { [ADA]: emptyUserData(), [BOB]: history },
    jobs: [job("job-bob", BOB, { status: "downloading" }), job("job-ada", ADA, { status: "downloading" })],
  });
  t.after(harness.close);
  const resourceId = harness.resources.add({ url: "http://example.test/film.mkv" }, { userId: BOB, sid: "sid-bob", expiresAt: Date.now() + 60_000 }, "media");
  harness.deviceTickets.set("ticket-bob", { owner: { userId: BOB, sid: "sid-bob", expiresAt: Date.now() + 60_000 } } as DeviceDownloadTicket);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { disabled: true } });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { disabled: boolean }).disabled, true);
  assert.deepEqual(harness.paused, ["job-bob"], "only the switched-off account's work pauses");
  assert.deepEqual(harness.removed, [], "a pause keeps the queue position");
  assert.notEqual(harness.store.userData(BOB).watchlist["movie:tt1"], undefined, "its history survives");
  assert.equal(harness.store.users().some((entry) => entry.id === BOB), true, "the record is kept");
  assert.equal(harness.deviceTickets.size, 0, "an in-flight grant is dropped");
  assert.throws(() => harness.resources.get(resourceId, "sid-bob", "media"), "a resource already open is revoked");

  const back = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { disabled: false } });
  assert.equal(back.status, 200);
  assert.equal((await back.json() as { disabled: boolean }).disabled, false, "nothing was lost and it is reversible");
});

test("a password an administrator sets for a child is final, and marking a child clears the owed change", async (t) => {
  const harness = await mount({ users: [admin, { ...bob, child: true }, account({ id: "usr_00000009", username: "cid", mustChangePassword: true })] });
  t.after(harness.close);

  const reset = await api(harness.base, `/api/users/${BOB}/password`, { method: "PATCH", body: { password: "brand-new" } });
  assert.equal(reset.status, 200);
  assert.equal((await reset.json() as { mustChangePassword: boolean }).mustChangePassword, false, "a child cannot change it, so it owes nothing");
  assert.equal(await verifyPassword("brand-new", findUserById(harness.store.users(), BOB)!.passwordHash), true);

  const marked = await api(harness.base, "/api/users/usr_00000009", { method: "PATCH", body: { child: true } });
  assert.equal(marked.status, 200);
  assert.equal((await marked.json() as { mustChangePassword: boolean }).mustChangePassword, false);
});

test("an administrator setting a password sweeps that account and leaves their own session alone", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);
  const mine = harness.resources.add({ url: "http://example.test/mine.mkv" }, { userId: ADA, sid: "sid-ada", expiresAt: Date.now() + 60_000 }, "media");
  const theirs = harness.resources.add({ url: "http://example.test/theirs.mkv" }, { userId: BOB, sid: "sid-bob", expiresAt: Date.now() + 60_000 }, "media");

  const response = await api(harness.base, `/api/users/${BOB}/password`, { method: "PATCH", body: { password: "brand-new" } });
  assert.equal(response.status, 200);
  const body = await response.json() as { mustChangePassword: boolean };
  assert.equal(body.mustChangePassword, true);
  const record = findUserById(harness.store.users(), BOB)!;
  assert.notEqual(record.secret, `secret-${BOB}`, "the secret is rotated");
  assert.equal(await verifyPassword("brand-new", record.passwordHash), true);
  assert.throws(() => harness.resources.get(theirs, "sid-bob", "media"), "the target's own resources go");
  assert.equal(harness.resources.get(mine, "sid-ada", "media").id, mine, "the administrator's session is untouched");
});

test("an administrator turns off another account's two-factor sign-in", async (t) => {
  const factorUser = {
    ...bob,
    twoFactor: factorRecord("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", 1, ["a".repeat(64)]),
  };
  const harness = await mount({ users: [admin, factorUser] });
  t.after(harness.close);
  const oldCookie = createSession("secret-" + BOB, BOB, Date.now() + 60_000, "sid-two-factor");

  const response = await api(harness.base, `/api/users/${BOB}/two-factor`, { method: "DELETE" });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { twoFactor: boolean }).twoFactor, false);
  const updated = findUserById(harness.store.users(), BOB)!;
  assert.equal(updated.twoFactor, undefined);
  assert.notEqual(updated.secret, "secret-" + BOB);
  assert.deepEqual(updated.revoked, {});
  assert.deepEqual(harness.stoppedUsers, [BOB]);

  const old = await api(harness.base, "/api/auth/me", { cookie: oldCookie });
  assert.equal(old.status, 401, "the target's old session still worked");
});

test("administrator two-factor removal refuses self, an account without it, and non-admins", async (t) => {
  const factorUser = {
    ...bob,
    twoFactor: factorRecord("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", 1, ["a".repeat(64)]),
  };
  const harness = await mount({ users: [admin, factorUser, carol] });
  t.after(harness.close);

  const self = await api(harness.base, `/api/users/${ADA}/two-factor`, { method: "DELETE" });
  assert.equal(self.status, 409);
  assert.equal(await keyOf(self), "err.invalidRequest");
  const absent = await api(harness.base, `/api/users/${CAROL}/two-factor`, { method: "DELETE" });
  assert.equal(absent.status, 409);
  assert.equal(await keyOf(absent), "err.twoFactorOff");
  const denied = await api(harness.base, `/api/users/${BOB}/two-factor`, { method: "DELETE", user: BOB });
  assert.equal(denied.status, 403);
  assert.equal(await keyOf(denied), "err.notAllowed");
  assert.deepEqual(harness.stoppedUsers, []);
});

test("DELETE /api/users/:id sweeps the grant lists, the data and the unfinished work", async (t) => {
  const unfinished = path.join("Bob", "Film.mkv");
  const harness = await mount({
    users: [admin, bob, carol],
    userData: { [ADA]: emptyUserData(), [BOB]: emptyUserData(), [CAROL]: emptyUserData() },
    libraries: (dir) => [library(path.join(dir, "downloads"), [BOB, CAROL])],
    addons: [addon("alpha", [BOB, CAROL])],
    jobs: [
      job("job-bob", BOB, { target: `${LIBRARY}/${unfinished}`, libraryId: LIBRARY, received: 12 }),
      job("job-bob-done", BOB, { status: "completed", target: `${LIBRARY}/Bob/Done.mkv`, libraryId: LIBRARY, received: 10, total: 10 }),
      job("job-carol", CAROL, { target: `${LIBRARY}/Carol/Other.mkv`, libraryId: LIBRARY }),
    ],
    realQueue: true,
    files: async (dir) => {
      const root = path.join(dir, "downloads");
      await mkdir(path.join(root, "Bob"), { recursive: true });
      await mkdir(path.join(root, "Carol"), { recursive: true });
      await writeFile(path.join(root, unfinished + ".part"), "half");
      await writeFile(path.join(root, "Bob", "Done.mkv"), "whole");
      await writeFile(path.join(root, "Carol", "Other.mkv.part"), "half");
    },
  });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${BOB}`, { method: "DELETE" });
  assert.equal(response.status, 204);
  assert.equal(findUserById(harness.store.users(), BOB), undefined);
  assert.equal(findUserById(harness.store.users(), CAROL)?.username, "carol");
  assert.deepEqual(harness.store.libraries()[0]?.visibleTo, [CAROL]);
  assert.deepEqual(harness.store.addons()[0]?.allowedUsers, [CAROL]);
  assert.deepEqual(harness.jobs().map((entry) => entry.id).sort(), ["job-bob-done", "job-carol"]);

  // The partial file goes with the job; the finished film is library content and stays.
  const downloads = path.join(harness.dir, "downloads");
  assert.equal(await exists(path.join(downloads, "Bob", "Film.mkv.part")), false, "the partial file is cleaned up");
  assert.equal(await exists(path.join(downloads, "Bob", "Done.mkv")), true, "a completed file is not the account's to take");
  assert.equal(await exists(path.join(downloads, "Carol", "Other.mkv.part")), true, "another account's work is untouched");
});

test("DELETE /api/users/:id refuses the account the administrator is signed in with", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, `/api/users/${ADA}`, { method: "DELETE" });
  assert.equal(response.status, 409);
  assert.equal(await keyOf(response), "err.cannotDeleteSelf");
  assert.equal(findUserById(harness.store.users(), ADA)?.username, "ada");
});

test("an ordinary account can be created and can sign in", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const created = await api(harness.base, "/api/users", { method: "POST", body: { username: "bob", password: "unique-test-password", role: "user" } });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };

  const login = await api(harness.base, "/api/auth/login", { method: "POST", body: { username: "bob", password: "unique-test-password", remember: false } });
  assert.equal(login.status, 200);
  const cookie = parseCookies(login.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  assert.equal(sessionUserId(cookie), id, "the session is the new account's own");

  // It is an ordinary account: the accounts API is not its to call.
  const refused = await api(harness.base, "/api/users", { cookie });
  assert.equal(refused.status, 403);
  assert.equal(await keyOf(refused), "err.notAllowed");
});

const withDesktopRecovery = (t: import("node:test").TestContext, enabled = true) => {
  const previous = process.env.DESKTOP_LOCAL_BACKEND;
  t.after(() => {
    if (previous === undefined) delete process.env.DESKTOP_LOCAL_BACKEND;
    else process.env.DESKTOP_LOCAL_BACKEND = previous;
  });
  if (enabled) process.env.DESKTOP_LOCAL_BACKEND = "1";
  else delete process.env.DESKTOP_LOCAL_BACKEND;
};

test("desktop recovery status is available only on the local desktop backend", async (t) => {
  withDesktopRecovery(t, false);
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);

  const response = await api(harness.base, "/api/auth/desktop-recovery-key", { user: BOB });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { available: false, enabled: false });
});

test("an adult creates and replaces a single recovery key without exposing its digest", async (t) => {
  withDesktopRecovery(t);
  const passwordHash = await hashPassword("current-secret");
  const harness = await mount({ users: [admin, { ...bob, passwordHash }] });
  t.after(harness.close);

  const status = await api(harness.base, "/api/auth/desktop-recovery-key", { user: BOB });
  assert.deepEqual(await status.json(), { available: true, enabled: false });
  const firstResponse = await api(harness.base, "/api/auth/desktop-recovery-key", {
    method: "POST", user: BOB, body: { currentPassword: "current-secret" },
  });
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json() as { key: string; createdAt: string };
  assert.match(first.key, /^(?:[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}-){7}[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
  const stored = findUserById(harness.store.users(), BOB)!;
  assert.equal(stored.desktopRecoveryKey?.digest.length, 64);
  assert.equal(JSON.stringify(stored).includes(first.key), false);
  assert.equal(JSON.stringify(publicUser(stored)).includes(stored.desktopRecoveryKey!.digest), false);

  const secondResponse = await api(harness.base, "/api/auth/desktop-recovery-key", {
    method: "POST", user: BOB, body: { currentPassword: "current-secret" },
  });
  const second = await secondResponse.json() as { key: string };
  assert.notEqual(second.key, first.key);
  assert.notEqual(findUserById(harness.store.users(), BOB)?.desktopRecoveryKey?.digest, stored.desktopRecoveryKey?.digest);

  const reset = await api(harness.base, `/api/users/${BOB}/password`, {
    method: "PATCH", body: { password: "administrator-reset" },
  });
  assert.equal(reset.status, 200);
  assert.equal(findUserById(harness.store.users(), BOB)?.desktopRecoveryKey, undefined);
});

test("recovery key creation checks a live factor and consumes a recovery code in the write", async (t) => {
  withDesktopRecovery(t);
  const passwordHash = await hashPassword("current-secret");
  const factorSecret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  const recoveryCode = "ABCDE-FGHJK";
  const harness = await mount({
    users: [admin, {
      ...bob,
      passwordHash,
      twoFactor: factorRecord(factorSecret, totpCounter(Date.now()) - 2, [hashRecoveryCode(recoveryCode)]),
    }],
  });
  t.after(harness.close);

  const missing = await api(harness.base, "/api/auth/desktop-recovery-key", {
    method: "POST", user: BOB, body: { currentPassword: "current-secret" },
  });
  assert.equal(missing.status, 400);
  assert.equal(await keyOf(missing), "err.codeRequired");

  const issued = await api(harness.base, "/api/auth/desktop-recovery-key", {
    method: "POST", user: BOB, body: { currentPassword: "current-secret", recoveryCode },
  });
  assert.equal(issued.status, 200);
  assert.deepEqual(findUserById(harness.store.users(), BOB)?.twoFactor?.recovery, []);

  const code = totpAt(factorSecret, totpCounter(Date.now()));
  const withCode = await api(harness.base, "/api/auth/desktop-recovery-key", {
    method: "POST", user: BOB, body: { currentPassword: "current-secret", code },
  });
  assert.equal(withCode.status, 200);
  const replay = await api(harness.base, "/api/auth/desktop-recovery-key", {
    method: "POST", user: BOB, body: { currentPassword: "current-secret", code },
  });
  assert.equal(replay.status, 400);
  assert.equal(await keyOf(replay), "err.badCode");
});

test("a recovery key resets once, rejects a missing or wrong key, and cannot be replayed", async (t) => {
  withDesktopRecovery(t);
  const passwordHash = await hashPassword("current-secret");
  const harness = await mount({ users: [admin, { ...bob, passwordHash }] });
  t.after(harness.close);
  const liveBob = findUserById(harness.store.users(), BOB)!;
  await harness.store.update((state) => {
    state.deviceAccounts = {
      "bob-device": {
        description: "Living room TV",
        entries: { [BOB]: deviceEntryFor(liveBob) },
        active: { userId: BOB, sid: "bob-slot", expiresAt: Date.now() + 60_000, remember: true },
      },
    };
  });

  const issued = await api(harness.base, "/api/auth/desktop-recovery-key", {
    method: "POST", user: BOB, body: { currentPassword: "current-secret" },
  });
  const { key } = await issued.json() as { key: string };
  const before = JSON.stringify(findUserById(harness.store.users(), BOB));
  await assert.rejects(
    harness.store.resetPasswordFromEnv("bob", "missing-key-password", { force: true }),
    (error: unknown) => (error as { messageKey?: string }).messageKey === "err.desktopRecoveryInvalidKey",
  );
  assert.equal(JSON.stringify(findUserById(harness.store.users(), BOB)), before);
  await assert.rejects(
    harness.store.resetPasswordFromEnv("bob", "wrong-key-password", {
      force: true, recoveryKey: "0000-0000-0000-0000-0000-0000-0000-0000",
    }),
    (error: unknown) => (error as { messageKey?: string }).messageKey === "err.desktopRecoveryInvalidKey",
  );
  assert.equal(JSON.stringify(findUserById(harness.store.users(), BOB)), before);

  const reset = await harness.store.resetPasswordFromEnv("bob", "new-password", {
    force: true, recoveryKey: key,
  });
  assert.equal(reset.outcome, "reset");
  const changed = findUserById(harness.store.users(), BOB)!;
  assert.equal(changed.desktopRecoveryKey, undefined);
  assert.equal(await verifyPassword("new-password", changed.passwordHash), true);
  assert.equal(harness.store.deviceAccounts()["bob-device"], undefined);
  const afterReset = JSON.stringify(changed);
  await assert.rejects(
    harness.store.resetPasswordFromEnv("bob", "replayed-password", {
      force: true, recoveryKey: key,
    }),
    (error: unknown) => (error as { messageKey?: string }).messageKey === "err.desktopRecoveryInvalidKey",
  );
  assert.equal(JSON.stringify(findUserById(harness.store.users(), BOB)), afterReset);
});

test("a child cannot provision a desktop recovery key", async (t) => {
  withDesktopRecovery(t);
  const harness = await mount({ users: [admin, { ...bob, child: true }] });
  t.after(harness.close);

  const status = await api(harness.base, "/api/auth/desktop-recovery-key", { user: BOB });
  assert.equal(status.status, 403);
  const issue = await api(harness.base, "/api/auth/desktop-recovery-key", {
    method: "POST", user: BOB, body: { currentPassword: "anything" },
  });
  assert.equal(issue.status, 403);
});

test("disabling an account or resetting its password removes its entries and slots", async (t) => {
  for (const action of ["disable", "reset"] as const) {
    const harness = await mount({ users: [admin, bob, carol] });
    t.after(harness.close);
    const liveBob = findUserById(harness.store.users(), BOB)!;
    const liveCarol = findUserById(harness.store.users(), CAROL)!;
    await harness.store.update((state) => {
      state.deviceAccounts = {
        "bob-device": {
          description: "Living room TV",
          entries: {
            [BOB]: deviceEntryFor(liveBob),
            [CAROL]: deviceEntryFor(liveCarol),
          },
          active: {
            userId: BOB,
            sid: "bob-slot",
            expiresAt: Date.now() + 60_000,
            remember: true,
          },
        },
      };
    });
    const response = action === "disable"
      ? await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { disabled: true } })
      : await api(harness.base, `/api/users/${BOB}/password`, {
        method: "PATCH",
        body: { password: "administrator-chosen-password-42" },
      });
    assert.equal(response.status, 200, action);
    const record = harness.store.deviceAccounts()["bob-device"]!;
    assert.equal(record.active, undefined, action);
    assert.equal(record.entries[BOB], undefined, action);
    assert.ok(record.entries[CAROL], action);
  }
});

test("administrator two-factor removal removes the account's device entries and slots", async (t) => {
  const bobWithFactor = {
    ...bob,
    twoFactor: factorRecord("JBSWY3DPEHPK3PXP", 1),
  };
  const harness = await mount({ users: [admin, bobWithFactor] });
  t.after(harness.close);
  const liveBob = findUserById(harness.store.users(), BOB)!;
  await harness.store.update((state) => {
    state.deviceAccounts = {
      "bob-device": {
        description: "Living room TV",
        entries: { [BOB]: deviceEntryFor(liveBob) },
        active: {
          userId: BOB,
          sid: "bob-slot",
          expiresAt: Date.now() + 60_000,
          remember: true,
        },
      },
    };
  });
  const response = await api(harness.base, `/api/users/${BOB}/two-factor`, { method: "DELETE" });
  assert.equal(response.status, 200);
  assert.equal(harness.store.deviceAccounts()["bob-device"], undefined);
});

test("deleting an account removes its entries everywhere and prunes empty records", async (t) => {
  const harness = await mount({ users: [admin, bob, carol] });
  t.after(harness.close);
  const liveBob = findUserById(harness.store.users(), BOB)!;
  const liveCarol = findUserById(harness.store.users(), CAROL)!;
  await harness.store.update((state) => {
    state.deviceAccounts = {
      shared: {
        description: "Shared TV",
        active: { userId: BOB, sid: "bob-slot", expiresAt: Date.now() + 60_000, remember: true },
        entries: {
          [BOB]: deviceEntryFor(liveBob),
          [CAROL]: deviceEntryFor(liveCarol),
        },
      },
      lonely: {
        description: "Bob's phone",
        entries: { [BOB]: deviceEntryFor(liveBob) },
      },
    };
  });
  assert.equal((await api(harness.base, `/api/users/${BOB}`, { method: "DELETE" })).status, 204);
  const shared = harness.store.deviceAccounts().shared!;
  assert.equal(shared.active, undefined);
  assert.equal(shared.entries[BOB], undefined);
  assert.ok(shared.entries[CAROL], "another account on the device is untouched");
  assert.equal(harness.store.deviceAccounts().lonely, undefined);
});

test("an account is last active when it last signed in, used a device or used its TV addon link", async (t) => {
  let now = Date.parse("2026-12-19T18:15:00.000Z");
  const devices = new DeviceRegistry({ now: () => now });
  const addonUse = new AddonUseRegistry({ now: () => now });
  const signedIn = { ...bob, lastSeenAt: new Date(now).toISOString() };
  const harness = await mount({ users: [admin, signedIn], devices, addonUse });
  t.after(harness.close);
  const listed = async () => {
    const answer = await api(harness.base, "/api/users", { user: ADA });
    return ((await answer.json()) as Array<{ id: string; lastActiveAt?: string; deviceCount?: number }>).find((entry) => entry.id === BOB)!;
  };
  assert.equal((await listed()).lastActiveAt, "2026-12-19T18:15:00.000Z", "the sign-in alone");

  const info: SessionInfo = { userId: BOB, sid: "phone", expiresAt: now + 30 * 86_400_000, maxExpiresAt: now + 30 * 86_400_000, remember: true };
  devices.observe({ info, user: findUserById(harness.store.users(), BOB)!, identify: true, userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36", address: () => ({ resolved: true, address: "203.0.113.9" }) });
  now = Date.parse("2026-12-19T18:32:00.000Z");
  devices.observe({ info, user: findUserById(harness.store.users(), BOB)!, identify: false, address: () => ({ resolved: true, address: "203.0.113.9" }) });
  assert.deepEqual(await listed().then(({ lastActiveAt, deviceCount }) => ({ lastActiveAt, deviceCount })),
    { lastActiveAt: "2026-12-19T18:32:00.000Z", deviceCount: 1 }, "a request of a signed-in device, not only its sign-in");

  await harness.store.update((state) => { issueAddonInstallation(findUserById(state.users ?? [], BOB)!); });
  now = Date.parse("2026-12-20T12:50:00.000Z");
  addonUse.note(findUserById(harness.store.users(), BOB)!, { resolved: true, address: "203.0.113.9" });
  assert.deepEqual(await listed().then(({ lastActiveAt, deviceCount }) => ({ lastActiveAt, deviceCount })),
    { lastActiveAt: "2026-12-20T12:50:00.000Z", deviceCount: 2 }, "a film played through the TV addon link");

  await harness.store.update((state) => { issueAddonInstallation(findUserById(state.users ?? [], BOB)!); });
  assert.deepEqual(await listed().then(({ lastActiveAt, deviceCount }) => ({ lastActiveAt, deviceCount })),
    { lastActiveAt: "2026-12-19T18:32:00.000Z", deviceCount: 1 }, "a rotated link leaves its old use behind");
});

test("the role follows the download permissions", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);
  const roleOf = (id: string) => findUserById(harness.store.users(), id)?.roleId;
  const patch = async (body: Record<string, unknown>) => {
    const response = await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body });
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { roleId: string }).roleId, roleOf(BOB));
  };

  await patch({ permissions: { downloadToLibrary: true } });
  assert.equal(roleOf(BOB), "downloader");
  await patch({ permissions: { downloadToDevice: false } });
  assert.equal(roleOf(BOB), "library-downloads");
  await patch({ child: true });
  assert.equal(roleOf(BOB), "library-downloads");
  await patch({ child: false, permissions: { downloadToLibrary: false } });
  assert.equal(roleOf(BOB), "watch-only");

  const created = await api(harness.base, "/api/users", {
    method: "POST", body: { username: "eva-new", password: "tajneheslo", permissions: { downloadToLibrary: true } },
  });
  assert.equal(created.status, 201);
  assert.equal(roleOf((await created.json() as { id: string }).id), "downloader");
});

test("a library manager keeps the role through other edits and loses it as an administrator", async (t) => {
  const manager = account({ id: BOB, username: "bob", roleId: "library-manager", permissions: { downloadToLibrary: true, downloadToDevice: true } });
  const harness = await mount({ users: [admin, manager] });
  t.after(harness.close);
  const roleAfter = async (body: Record<string, unknown>) => {
    assert.equal((await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body })).status, 200);
    return findUserById(harness.store.users(), BOB)?.roleId;
  };
  assert.equal(await roleAfter({ sessionDays: 7 }), "library-manager");
  assert.equal(await roleAfter({ permissions: { downloadToLibrary: true } }), "library-manager");
  assert.equal(await roleAfter({ disabled: true }), "library-manager");
  assert.equal(await roleAfter({ disabled: false, role: "admin" }), "downloader");
  assert.equal(await roleAfter({ role: "user" }), "downloader");
});

const manages = { roleId: "library-manager" };

test("an account is given a role by its id, and never together with permissions or the administrator switch", async (t) => {
  const harness = await mount({ users: [admin, bob] });
  t.after(harness.close);
  const patch = (body: Record<string, unknown>) => api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body });
  const given = await patch(manages);
  assert.equal(given.status, 200);
  const after = await given.json() as { roleId: string; permissions: unknown };
  assert.equal(after.roleId, "library-manager");
  assert.deepEqual(after.permissions, { downloadToLibrary: true, downloadToDevice: true }, "the copy an older server reads");
  assert.equal(findUserById(harness.store.users(), BOB)?.permissionsVersion, 1);
  assert.equal(harness.permissionChanges, 1);

  assert.equal((await patch({ ...manages, permissions: { downloadToLibrary: true } })).status, 400);
  assert.equal((await patch({ ...manages, role: "admin" })).status, 400);
  assert.equal((await patch({ roleId: "role_00000000" })).status, 404);
  assert.equal((await patch({ roleId: "constructor" })).status, 404);
  assert.equal((await api(harness.base, `/api/users/${ADA}`, { method: "PATCH", body: manages })).status, 400);
  assert.equal(findUserById(harness.store.users(), BOB)?.roleId, "library-manager");

  const created = await api(harness.base, "/api/users", { method: "POST", body: { username: "eva-new", password: "tajneheslo", ...manages } });
  assert.equal(created.status, 201);
  assert.equal((await created.json() as { roleId: string }).roleId, "library-manager");
  assert.equal((await api(harness.base, "/api/users", { method: "POST", body: { username: "ivo-new", password: "tajneheslo", role: "admin", ...manages } })).status, 400);
});

test("a custom role is made, changed with everybody who holds it, and kept while it is in use", async (t) => {
  const harness = await mount({
    users: [admin, bob, carol],
    libraries: (dir) => [library(path.join(dir, "downloads"), [CAROL])],
  });
  t.after(harness.close);
  const call = async (method: string, pathname: string, body?: unknown) => {
    const response = await api(harness.base, pathname, { method, body });
    return { status: response.status, body: response.status === 204 ? undefined : await response.json() as any };
  };
  const user = (id: string) => findUserById(harness.store.users(), id)!;

  const made = await call("POST", "/api/roles", { name: "  Film   curator ", rights: { editMetadata: true, downloadToDevice: true } });
  assert.equal(made.status, 201);
  const id = made.body.id as string;
  assert.match(id, /^role_[0-9a-f]{8}$/);
  assert.equal(made.body.name, "Film curator");
  assert.deepEqual(made.body.rights, { downloadToLibrary: false, downloadToDevice: true, editMetadata: true, manageFiles: false });
  assert.equal((await call("POST", "/api/roles", { name: "film CURATOR" })).body.messageKey, "err.roleNameTaken");
  assert.equal((await call("POST", "/api/roles", { name: " " })).status, 400);
  for (const rights of [{ admin: true }, { manageFiles: "yes" }, [], null]) assert.equal((await call("POST", "/api/roles", { name: "Other", rights })).status, 400);

  assert.equal((await call("PATCH", `/api/users/${BOB}`, { roleId: id })).status, 200);
  assert.equal((await call("PUT", `/api/libraries/${LIBRARY}/roles/${CAROL}`, { roleId: id })).status, 200);
  const listed = (await call("GET", "/api/roles")).body as Array<{ id: string; builtIn?: boolean; accounts: unknown[]; libraries: unknown[] }>;
  assert.deepEqual(listed.find((role) => role.id === id)!.accounts, [{ id: BOB, username: "bob" }]);
  assert.deepEqual(listed.find((role) => role.id === id)!.libraries, [{ id: LIBRARY, name: "Downloads", userId: CAROL, username: "carol" }]);
  assert.deepEqual(listed.find((role) => role.id === "viewer")!.accounts, [{ id: CAROL, username: "carol" }], "an administrator holds no role");

  const versions = [user(ADA), user(BOB), user(CAROL)].map((entry) => entry.permissionsVersion);
  const changes = harness.permissionChanges;
  assert.equal((await call("PATCH", `/api/roles/${id}`, { rights: { downloadToLibrary: true } })).status, 200);
  assert.deepEqual(user(BOB).permissions, { downloadToLibrary: true, downloadToDevice: true });
  assert.deepEqual(user(CAROL).permissions, bob.permissions, "downloads never come from a library role");
  assert.deepEqual([user(ADA), user(BOB), user(CAROL)].map((entry) => entry.permissionsVersion), [versions[0], versions[1]! + 1, versions[2]! + 1]);
  assert.equal(harness.permissionChanges, changes + 2);
  assert.equal((await call("PATCH", `/api/roles/${id}`, { name: "Curator" })).body.name, "Curator");
  assert.equal(harness.permissionChanges, changes + 2, "a name changes nobody's rights");

  const refused = await call("DELETE", `/api/roles/${id}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.messageKey, "err.roleInUse");
  assert.match(refused.body.error, /bob, carol \(Downloads\)/);
  await call("PATCH", `/api/users/${BOB}`, { roleId: "viewer" });
  await call("PUT", `/api/libraries/${LIBRARY}/roles/${CAROL}`, { roleId: null });
  assert.equal((await call("DELETE", `/api/roles/${id}`)).status, 204);
  assert.equal((await call("DELETE", `/api/roles/${id}`)).status, 404);
  assert.equal((await call("PATCH", "/api/roles/viewer", { name: "x" })).status, 409);
  assert.equal((await call("DELETE", "/api/roles/viewer")).status, 409);

  for (let index = 0; index < 20; index += 1) assert.equal((await call("POST", "/api/roles", { name: `Role ${index}` })).status, 201);
  assert.equal((await call("POST", "/api/roles", { name: "One too many" })).body.messageKey, "err.tooManyRoles");
});

test("a library role needs the tick, and goes with the account or with its promotion", async (t) => {
  const harness = await mount({
    users: [admin, bob, carol],
    libraries: (dir) => [library(path.join(dir, "downloads"), [BOB, CAROL])],
    connections: [connection()],
    remoteLibraries: [remoteLibrary([BOB])],
  });
  t.after(harness.close);
  const remote = remoteLibrary([]).id;
  const put = (pathname: string, roleId: unknown) => api(harness.base, pathname, { method: "PUT", body: { roleId } }).then((response) => response.status);
  assert.equal(await put(`/api/libraries/${LIBRARY}/roles/${BOB}`, "library-manager"), 200);
  assert.equal(await put(`/api/libraries/${LIBRARY}/roles/${CAROL}`, "watch-only"), 200);
  assert.equal(await put(`/api/remote-libraries/${remote}/roles/${BOB}`, "library-manager"), 200);
  assert.equal(await put(`/api/remote-libraries/${remote}/roles/${CAROL}`, "library-manager"), 409, "carol does not see it");
  assert.equal(await put(`/api/libraries/${LIBRARY}/roles/${ADA}`, "viewer"), 409);
  assert.equal(await put(`/api/libraries/${LIBRARY}/roles/${BOB}`, "role_00000000"), 404);
  assert.equal(await put(`/api/libraries/lib_ffffffff/roles/${BOB}`, "viewer"), 404);
  assert.equal(await put(`/api/libraries/${LIBRARY}/roles/usr_ffffffff`, "viewer"), 404);
  assert.equal(await put(`/api/libraries/${LIBRARY}/roles/${BOB}`, 7), 400);

  const rows = await (await api(harness.base, "/api/users")).json() as Array<{ id: string; libraryRoles: unknown[] }>;
  assert.deepEqual(rows.find((row) => row.id === BOB)!.libraryRoles, [
    { libraryId: LIBRARY, roleId: "library-manager" }, { libraryId: remote, roleId: "library-manager" },
  ]);
  const version = findUserById(harness.store.users(), BOB)!.permissionsVersion;
  assert.equal(await put(`/api/libraries/${LIBRARY}/roles/${BOB}`, "library-manager"), 200);
  assert.equal(findUserById(harness.store.users(), BOB)!.permissionsVersion, version, "the same role again changes nothing");

  assert.equal((await api(harness.base, `/api/users/${BOB}`, { method: "PATCH", body: { role: "admin" } })).status, 200);
  assert.deepEqual(harness.store.libraries()[0]!.roleOverrides, { [CAROL]: "watch-only" });
  assert.equal(harness.store.remoteLibraries()[0]!.roleOverrides, undefined);
  assert.equal((await api(harness.base, `/api/users/${CAROL}`, { method: "DELETE" })).status, 204);
  assert.equal("roleOverrides" in harness.store.libraries()[0]!, false);
});

test("a start drops the library roles an older server left behind and keeps custom roles", async (t) => {
  const custom = { id: "role_0000000a", name: "Curator", rights: { downloadToLibrary: false, downloadToDevice: true, editMetadata: true, manageFiles: false } };
  const harness = await mount({
    users: [admin, { ...bob, roleId: custom.id }, carol],
    roles: [custom, { id: "viewer", name: "Fake", rights: { manageFiles: true } }, null],
    libraries: (dir) => [{ ...library(path.join(dir, "downloads"), [ADA, BOB]), roleOverrides: { [ADA]: "library-manager", [BOB]: "role_ffffffff", [CAROL]: "library-manager", usr_ffffffff: "viewer" } }],
  });
  t.after(harness.close);
  assert.deepEqual(harness.store.roles(), [custom]);
  assert.equal(findUserById(harness.store.users(), BOB)!.roleId, custom.id);
  assert.deepEqual(harness.store.libraries()[0]!.roleOverrides, { [BOB]: "role_ffffffff" });
});
