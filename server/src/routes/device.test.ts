import { createServer, get, type IncomingMessage } from "node:http";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import { saveDeviceTickets, takeDeviceTickets } from "../device-tickets.js";
import { DeviceTransfers } from "../device-transfers.js";
import { HLS_STALL_MS } from "../downloads.js";
import { messageKeyOf } from "../errors.js";
import { remoteDownloadKey } from "../media-server-download.js";
import { remoteSecretStamp, sealRemoteContent } from "../media-server-reference.js";
import { MediaServerError } from "../media-server-types.js";
import { mediaResources, ResourceError, type ResourceOwner } from "../media-resources.js";
import type { MediaInfo } from "../probe.js";
import { SourceAdmissionValidationError, type SourceAdmissionSnapshotV1 } from "../source-admission.js";
import { RULE_PRESETS, SOURCE_PROFILE_IDS } from "../source-profiles.js";
import type { Store, StoredSourceProfile } from "../store.js";
import type { RulesProfileResolution } from "../source-profile-resolver.js";
import type { StreamItem, SubtitleItem } from "../types.js";
import type { AddonRecord } from "../types.js";
import type { UserPermissions, UserRecord } from "../users.js";
import { registerDeviceRoutes, type DeviceDeps } from "./device.js";

const ADA: ResourceOwner = { userId: "usr_00000001", sid: "sid-ada", expiresAt: Date.now() + 60_000 };
const BOB: ResourceOwner = { userId: "usr_00000002", sid: "sid-bob", expiresAt: Date.now() + 60_000 };
const TTL = 24 * 60 * 60_000;
const SOURCE = "Movies/Some Movie.mkv";
const ADA_ID = "usr_00000001";
const BOB_ID = "usr_00000002";

interface Harness {
  base: string;
  tickets: DeviceDeps["deviceDownloadTickets"];
  transfers: DeviceTransfers;
  /** The rights of the ordinary account, so a test can take one away mid-flight. */
  permissions: UserPermissions;
  activities: Array<Record<string, unknown>>;
  resolverCalls: Array<{ tried: string[]; cursor?: unknown }>;
  materialized: Array<{ reference: unknown; kind: "movie" | "episode" }>;
  close(): Promise<void>;
}

/** The two routes keep the tickets in a map the server owns, so the harness hands over a real
 *  one and remembers which session a request speaks for. */
const mount = async (options: {
  holdLibrary?: (call: number) => Promise<void> | undefined;
  source?: StreamItem;
  /** What the media server answers for a row of its own: a policy that forbids downloading
   *  refuses the ticket the way the live server does. */
  download?: () => Promise<void>;
  open?: () => Promise<Response>;
  media?: MediaInfo;
  localProbe?: (path: string, signal?: AbortSignal) => Promise<MediaInfo | undefined>;
  inspect?: (stream: StreamItem, signal?: AbortSignal) => Promise<MediaInfo | undefined>;
  layout?: (stream: StreamItem, signal?: AbortSignal) => Promise<"split" | "ordinary" | "unknown">;
  localCopyForDevice?: (type: string, id: string) => Promise<{ path: string; libraryId: string } | undefined>;
  admission?: (reference: unknown, kind: "movie" | "episode") => SourceAdmissionSnapshotV1;
  profiles?: StoredSourceProfile[];
  preferredProfile?: string;
  sourceProviders?: boolean;
  resolveSource?: (input: {
    tried: string[];
    cursor?: unknown;
    signal: AbortSignal;
    operation: string;
  }) => Promise<RulesProfileResolution>;
  sourceDeadlineMs?: number;
  deviceInput?: (stream: StreamItem) => string;
  understood?: (userId: string) => Set<number>;
  remoteLibraries?: Array<{ id: string; remoteUuid?: string }>;
  /** The links a server that ended left behind. */
  tickets?: DeviceDeps["deviceDownloadTickets"];
  /** A device that asks for more only this many milliseconds after every piece. */
  slow?: number;
} = {}): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-device-"));
  const file = path.join(dir, "Some Movie.mkv");
  await writeFile(file, "movie bytes");
  const activities: Array<Record<string, unknown>> = [];
  const tickets: DeviceDeps["deviceDownloadTickets"] = options.tickets ?? new Map();
  const transfers = new DeviceTransfers();
  const resolverCalls: Array<{ tried: string[]; cursor?: unknown }> = [];
  const materialized: Array<{ reference: unknown; kind: "movie" | "episode" }> = [];
  let libraryCalls = 0;
  const ownerOf = (req: express.Request) => (req.header("x-user") === "bob" ? BOB : ADA);
  const permissions: UserPermissions = { downloadToLibrary: false, downloadToDevice: true };
  const account = (id: string, username: string, role: "admin" | "user"): UserRecord => ({
    id, username, role, secret: `${username}-secret`, createdAt: "2026-01-01T00:00:00.000Z",
    permissions: role === "admin" ? { downloadToLibrary: false, downloadToDevice: false } : permissions,
    permissionsVersion: 0,
  } as unknown as UserRecord);
  // The administrator's stored flags are deliberately false: the role is what grants.
  const ada = account(ADA_ID, "ada", "admin");
  const bob = account(BOB_ID, "bob", "user");

  const deps: DeviceDeps = {
    store: {
      addons: () => options.sourceProviders ? [{
        key: "streams",
        manifestUrl: "https://streams.example/manifest.json",
        role: "source",
        enabled: true,
        globalSearch: true,
        allowedUsers: [BOB_ID],
        addedAt: "2026-01-01T00:00:00.000Z",
        manifest: { id: "streams", name: "Streams", version: "1.0.0", resources: [{ name: "stream" }] },
      } as AddonRecord] : [],
      libraries: () => [],
      prefs: () => ({
        audioLanguage: "cs",
        subtitleLanguage: "en",
        ...(options.preferredProfile === undefined ? {} : { downloadSourceProfile: options.preferredProfile }),
      }),
      sourceProfiles: () => options.profiles ?? [],
      remoteLibraries: () => options.remoteLibraries ?? [],
      mediaConnections: () => [],
      userData: () => ({ addonOrder: [] }),
    } as unknown as Store,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser: (req: express.Request) => (req.header("x-user") === "bob" ? bob : ada),
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    countBytes: () => undefined,
    stats: { activity: { record: (entry: Record<string, unknown>) => activities.push(entry) } } as unknown as DeviceDeps["stats"],
    deviceDownloadTickets: tickets,
    deviceTransfers: transfers,
    understoodSounds: { of: async (userId: string) => options.understood?.(userId) ?? new Set() } as unknown as DeviceDeps["understoodSounds"],
    DEVICE_TICKET_TTL: TTL,
    httpSourceOf: async () => options.source ?? ({ url: `file://${SOURCE}` } as StreamItem),
    libraryTarget: async (value: string) => {
      await options.holdLibrary?.(++libraryCalls);
      if (value !== SOURCE) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
      return file;
    },
    mediaSource: () => undefined,
    mediaSources: {
      authorize: async (_stream: StreamItem, _owner: ResourceOwner, _signal?: AbortSignal, asked?: { download?: boolean }) => {
        if (asked?.download && options.download) await options.download();
      },
      open: (stream: StreamItem) => options.open ? options.open() : Promise.resolve(new Response(stream.url)),
    } as unknown as DeviceDeps["mediaSources"],
    playback: {
      inspect: (stream: StreamItem, signal?: AbortSignal) => options.inspect
        ? options.inspect(stream, signal)
        : Promise.resolve(stream.url === undefined ? options.media : undefined),
      layout: (stream: StreamItem, signal?: AbortSignal) => options.layout
        ? options.layout(stream, signal)
        : Promise.resolve("ordinary" as const),
      deviceInput: (stream: StreamItem) => options.deviceInput?.(stream) ?? stream.url ?? "",
    },
    probeMedia: (input: string, signal?: AbortSignal) => options.localProbe
      ? options.localProbe(input, signal)
      : Promise.resolve(options.media),
    localCopyForDevice: options.localCopyForDevice
      ? (type: string, id: string) => options.localCopyForDevice!(type, id)
      : async () => undefined,
    materializeDeviceSource: (_owner, reference: unknown, kind: "movie" | "episode") => {
      materialized.push({ reference, kind });
      if (!options.admission) throw new Error("No device source admission configured");
      return options.admission(reference, kind);
    },
    resolveDeviceSource: async (input) => {
      resolverCalls.push(input.cursor === undefined
        ? { tried: [...input.source.tried] }
        : { tried: [...input.source.tried], cursor: input.cursor });
      if (!options.resolveSource) throw new Error("No device source resolver configured");
      return options.resolveSource({
        tried: input.source.tried,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        signal: input.signal,
        operation: input.snapshot.operation,
      });
    },
    deviceSourceDeadlineMs: options.sourceDeadlineMs ?? 90_000,
    ownerOf,
    pruneDeviceDownloadTickets: () => {
      const now = Date.now();
      for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key);
    },
    statMeta: () => ({ source: "download", provider: "example.test", title: "Some Movie.mkv", kind: "other" }),
    trackMedia: () => undefined,
  };

  const app = express();
  app.use(express.json());
  if (options.slow) app.use((_req, res, next) => {
    const write = res.write.bind(res) as (...args: unknown[]) => boolean;
    const emit = res.emit.bind(res) as (name: string, ...args: unknown[]) => boolean;
    res.write = ((...args: unknown[]) => {
      write(...args);
      setTimeout(() => emit("drain"), options.slow);
      return false;
    }) as typeof res.write;
    // The socket takes far more than this device does.
    res.emit = ((name: string, ...args: unknown[]) => name !== "drain" && emit(name, ...args)) as typeof res.emit;
    next();
  });
  registerDeviceRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    tickets,
    transfers,
    permissions,
    activities,
    resolverCalls,
    materialized,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
};

const api = (base: string, pathname: string, init: { method?: string; body?: unknown; user?: "ada" | "bob" } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.user ? { "x-user": init.user } : {}),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

const phoneMedia = (overrides: Partial<MediaInfo> = {}): MediaInfo => ({
  container: "mov,mp4,m4a,3gp,3g2,mj2",
  duration: 7_200,
  bitrate: 8_000_000,
  video: { codec: "h264", codecTag: "avc1", profile: "High", pixelFormat: "yuv420p" },
  audio: { codec: "aac", channels: 2 },
  audioTracks: [{ index: 0, codec: "aac", language: "en", channels: 2 }],
  subtitleTracks: [],
  ...overrides,
});

const rulesSnapshot = (): SourceAdmissionSnapshotV1 => ({
  schemaVersion: 1,
  profile: { id: "balanced", revision: 1, template: "rules" },
  operation: "downloadToDevice",
  providerKeys: ["addon:one"],
  policy: { constraints: {} } as SourceAdmissionSnapshotV1["policy"],
});

const storedRulesProfile = (id: string, revision = 1, unavailable = false): StoredSourceProfile => {
  const balanced = structuredClone(
    RULE_PRESETS.find((preset) => preset.id === SOURCE_PROFILE_IDS.balanced)!.rules,
  );
  return {
    id,
    revision,
    template: "rules",
    ...(id === SOURCE_PROFILE_IDS.balanced ? { nameKey: "rules.preset.balanced" } : { name: `Rules ${id}` }),
    parameters: unavailable
      ? { ...balanced, addons: { scope: { selected: ["missing"] }, order: "viewer" } }
      : balanced,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
};

const selected = (
  stream: StreamItem,
  subtitle?: SubtitleItem,
) => ({
  status: "selected",
  stream,
  ...(subtitle ? { subtitle } : {}),
  resolution: { checkedCandidates: 1 },
  settings: { movie: {}, series: {} },
  streamAddonIdentity: "stream-identity",
  searchStatus: "complete",
} as unknown as RulesProfileResolution);

test("POST /api/device-download mints a ticket for the caller that never outlives the session", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: {} });
  assert.equal(response.status, 201);
  const body = await response.json() as { url: string; filename: string };
  assert.equal(body.filename, "Some Movie.mkv");

  const ticket = harness.tickets.get(body.url.replace("/api/device-download/", ""));
  assert.ok(ticket, "the answered URL names the ticket that was stored");
  assert.equal(ticket.owner.sid, ADA.sid, "the ticket is bound to the caller's own session");
  assert.equal(ticket.expiresAt, ADA.expiresAt, "the session expires first, so its deadline wins");
  assert.ok(ticket.expiresAt > Date.now());
  assert.ok(ticket.expiresAt <= Date.now() + TTL);
});

test("GET /api/device-download/:id answers the caller's own ticket and refuses somebody else's", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: {} });
  const { url } = await minted.json() as { url: string };

  const own = await api(harness.base, url, { user: "ada" });
  assert.equal(own.status, 200);
  assert.equal(await own.text(), "movie bytes");

  const other = await api(harness.base, url, { user: "bob" });
  assert.equal(other.status, 404);
  const body = await other.json() as { messageKey?: string };
  assert.equal(body.messageKey, "err.downloadTicketExpired", "the answer says only that the link is not usable");
});

test("GET /api/device-download/:id drops an expired ticket instead of serving it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.tickets.set("expired", { owner: ADA, expiresAt: Date.now() - 1, filename: "Some Movie.mkv", source: { kind: "local", path: SOURCE } });

  const response = await api(harness.base, "/api/device-download/expired", { user: "ada" });
  assert.equal(response.status, 404);
  const body = await response.json() as { messageKey?: string };
  assert.equal(body.messageKey, "err.downloadTicketExpired");
  assert.equal(harness.tickets.has("expired"), false, "an expired ticket does not stay in the map");
});

test("POST /api/device-download refuses an account that may not save to the device", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.permissions.downloadToDevice = false;

  const response = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: {} });
  assert.equal(response.status, 403);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.downloadDeviceNotAllowed");
  assert.equal(harness.tickets.size, 0, "no ticket is minted");
});

test("taking the device permission away stops a ticket that was already minted", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: {} });
  assert.equal(minted.status, 201);
  const { url } = await minted.json() as { url: string };
  assert.equal((await api(harness.base, url, { user: "bob" })).status, 200, "the ticket works while the right is there");

  harness.permissions.downloadToDevice = false;
  const refused = await api(harness.base, url, { user: "bob" });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json() as { messageKey?: string }).messageKey, "err.downloadDeviceNotAllowed");
});


test("successful device transfer records its user, while HEAD does not", async (t) => {
  const harness = await mount();
  t.after(() => harness.close());
  const minted = await fetch(`${harness.base}/api/device-download`, { method: "POST", headers: { "content-type": "application/json", "x-user": "bob" }, body: "{}" });
  const ticket = await minted.json() as { url: string };
  await fetch(`${harness.base}${ticket.url}`, { method: "HEAD", headers: { "x-user": "bob" } });
  assert.equal(harness.activities.length, 0);
  const response = await fetch(`${harness.base}${ticket.url}`, { headers: { "x-user": "bob" } });
  await response.text();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.activities.length, 1);
  assert.equal(harness.activities[0].username, "bob");
  assert.equal(harness.activities[0].kind, "device");
  const partial = await fetch(`${harness.base}${ticket.url}`, { headers: { "x-user": "bob", range: "bytes=0-3" } });
  assert.equal(partial.status, 206);
  await partial.text();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.activities[1].partial, true);
  const missing = await fetch(`${harness.base}/api/device-download/missing`, { headers: { "x-user": "bob" } });
  assert.equal(missing.status, 404);
  assert.equal(harness.activities.length, 2);
});

test("a finished library download leaves a completed row in the registry", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: {} });
  const { url } = await minted.json() as { url: string };

  const response = await api(harness.base, url, { user: "bob" });
  assert.equal(await response.text(), "movie bytes");
  await settle();

  const rows = harness.transfers.list({ id: BOB_ID, role: "user" });
  assert.equal(rows.length, 1, "one row covers the whole download");
  assert.equal(rows[0].state, "completed");
  assert.equal(rows[0].sent, 11);
  assert.equal(rows[0].total, 11);
  assert.equal(rows[0].filename, "Some Movie.mkv");
  assert.equal(rows[0].source, "library");
  assert.equal("username" in rows[0], false, "an ordinary user never sees a username");
  assert.equal("app" in rows[0], false);
});

test("a HEAD request leaves no device transfer row", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: {} });
  const { url } = await minted.json() as { url: string };

  const response = await api(harness.base, url, { method: "HEAD", user: "bob" });
  assert.equal(response.status, 200);
  await settle();

  assert.deepEqual(harness.transfers.list({ id: BOB_ID, role: "user" }), []);
  assert.deepEqual(harness.transfers.list({ id: ADA_ID, role: "admin" }), []);
});

test("DELETE /api/device-transfers/:id refuses a stranger and stops the owner's transfer", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: {} });
  const { url } = await minted.json() as { url: string };
  const ticketId = url.replace("/api/device-download/", "");
  const response = await api(harness.base, url, { user: "ada" });
  await response.text();
  await settle();

  const row = harness.transfers.list({ id: ADA_ID, role: "admin" })[0];
  assert.ok(row, "the finished download is visible for ninety seconds");

  const stranger = await api(harness.base, `/api/device-transfers/${row.id}`, { method: "DELETE", user: "bob" });
  assert.equal(stranger.status, 404);
  assert.equal((await stranger.json() as { messageKey?: string }).messageKey, "err.itemNotFound");
  assert.equal(harness.tickets.has(ticketId), true, "a refused abort leaves the ticket alone");

  const owner = await api(harness.base, `/api/device-transfers/${row.id}`, { method: "DELETE", user: "ada" });
  assert.equal(owner.status, 204);
  assert.equal(harness.tickets.has(ticketId), false, "the ticket is deleted with the transfer");
});

test("a request still waiting when its transfer is stopped goes no further", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  // POST resolves the file once and the first GET once; the second GET waits.
  const harness = await mount({ holdLibrary: (call) => (call === 3 ? held : undefined) });
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: {} });
  const { url } = await minted.json() as { url: string };
  await (await api(harness.base, url, { user: "bob" })).text();
  await settle();

  const waiting = api(harness.base, url, { user: "bob" });
  await settle();
  const row = harness.transfers.list({ id: BOB_ID, role: "user" })[0];
  const stop = await api(harness.base, `/api/device-transfers/${row.id}`, { method: "DELETE", user: "bob" });
  assert.equal(stop.status, 204);
  release();

  const late = await waiting;
  assert.equal(late.status, 404);
  assert.equal((await late.json() as { messageKey?: string }).messageKey, "err.downloadTicketExpired");
  const [after] = harness.transfers.list({ id: BOB_ID, role: "user" });
  assert.equal(after.state, "interrupted");
});

test("DELETE /api/device-transfers clears the caller's finished rows only", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const user of ["ada", "bob"] as const) {
    const minted = await api(harness.base, "/api/device-download", { method: "POST", user, body: {} });
    const { url } = await minted.json() as { url: string };
    await (await api(harness.base, url, { user })).text();
  }
  await settle();

  const cleared = await api(harness.base, "/api/device-transfers", { method: "DELETE", user: "bob" });
  assert.equal(cleared.status, 204);
  assert.deepEqual(harness.transfers.list({ id: BOB_ID, role: "user" }), []);
  assert.equal(harness.transfers.list({ id: ADA_ID, role: "admin" }).length, 1, "ada's row stays");
});

test("a remote original the server never minted is refused, and no ticket is made for it", async (t) => {
  const harness = await mount({ source: { url: "media-server:forged" } });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: {} });
  assert.ok(response.status >= 400, `a forged source is refused, got ${response.status}`);
  assert.equal(harness.tickets.size, 0, "no ticket is minted for a remote original");
});

test("a media server's own original is saved to the device through a ticket like any other row", async (t) => {
  // The sealed address the listing minted: the server reads it itself, so the copy reaches the
  // device the way a copy into a local library does, with the account's right deciding.
  const sealed = sealRemoteContent({
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
    connectionId: "mconn_00000000000000000000000000000000", libraryId: "rlib_00000000000000000000000000000000",
    generation: 1, mediaSourceId: "v1",
    owner: { userId: ADA_ID, sid: "sid-ada", expiresAt: Date.now() + 60_000, secretStamp: remoteSecretStamp("secret") },
  });
  const harness = await mount({ source: { url: sealed, addonKey: "addon" } });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: { title: "Some Movie" } });
  const minted = await response.json() as { url: string; filename: string };
  assert.equal(response.status, 201, JSON.stringify(minted));
  assert.equal(harness.tickets.size, 1, "a ticket is minted");
  const [ticket] = [...harness.tickets.values()];
  assert.equal(ticket!.source.kind, "remote", "the ticket keeps the sealed source, never the address");
  assert.equal(JSON.stringify(ticket!.source).includes(sealed), true, "the sealed source stays in the server's own map");
  assert.equal(JSON.stringify(minted).includes("media-server:"), false, "the internal address never leaves the server");
});

test("a busy media-server quota is mapped during device download hand-over", async (t) => {
  const sealed = sealRemoteContent({
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
    connectionId: "mconn_00000000000000000000000000000000", libraryId: "rlib_00000000000000000000000000000000",
    generation: 1, mediaSourceId: "v1",
    owner: { userId: ADA_ID, sid: "sid-ada", expiresAt: Date.now() + 60_000, secretStamp: remoteSecretStamp("secret") },
  });
  const harness = await mount({
    source: { url: sealed, addonKey: "addon" },
    open: () => Promise.reject(new MediaServerError("busy", "x")),
  });
  t.after(harness.close);

  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: { title: "Some Movie" } });
  const { url } = await minted.json() as { url: string };
  const response = await api(harness.base, url, { user: "bob" });
  assert.equal(response.status, 429);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.mediaServerBusy");
});

test("a media server that forbids downloading mints no ticket for its own original", async (t) => {
  // The account's own right is what the app grants; whether the media server lets it download the
  // item is the media server's answer, asked again here rather than trusted from the listing that
  // drew the button. `contentDownloading: false` refuses a playable account exactly like this.
  const sealed = sealRemoteContent({
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
    connectionId: "mconn_00000000000000000000000000000000", libraryId: "rlib_00000000000000000000000000000000",
    generation: 1, mediaSourceId: "v1",
    owner: { userId: ADA_ID, sid: "sid-ada", expiresAt: Date.now() + 60_000, secretStamp: remoteSecretStamp("secret") },
  });
  const harness = await mount({
    source: { url: sealed, addonKey: "addon" },
    download: () => Promise.reject(new ResourceError(403, "FORBIDDEN")),
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: { title: "Some Movie" } });
  assert.equal(response.status, 403, await response.text());
  assert.equal(harness.tickets.size, 0, "no ticket is minted for a row the media server forbids");
});

test("fit apple describes an unchanged phone-compatible file and keeps its plan on the ticket", async (t) => {
  const media = phoneMedia({ subtitleTracks: [{ index: 0, codec: "subrip", language: "cs", title: "Czech" }] });
  const harness = await mount({ media });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-download", {
    method: "POST",
    user: "ada",
    body: { title: "Film", fit: "apple" },
  });
  assert.equal(response.status, 201);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.filename, "Some Movie.mkv");
  assert.equal(body.converted, false);
  assert.equal(body.size, Buffer.byteLength("movie bytes"));
  assert.equal(body.duration, 7_200);
  assert.deepEqual(body.texts, [{ lang: "cs", title: "Czech" }]);
  assert.deepEqual(body.playback, {
    mode: "direct",
    playlist: false,
    offset: 0,
    duration: 7_200,
    video: "h264",
    audio: "aac",
    hardware: false,
    acceleration: false,
    audioTracks: [{ index: 0, codec: "aac", language: "en", channels: 2 }],
    subtitleTracks: [],
    audioTrack: 0,
    subtitleTrack: null,
    quality: null,
  });
  const ticket = harness.tickets.get(String(body.url).replace("/api/device-download/", ""));
  assert.deepEqual(ticket?.copyPlan, { fit: "original" });
});

const sealed = () => sealRemoteContent({
  provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
  connectionId: "mconn_00000000000000000000000000000000", libraryId: "rlib_00000000000000000000000000000000",
  generation: 1, mediaSourceId: "v1",
  owner: { userId: ADA_ID, sid: "sid-ada", expiresAt: Date.now() + 60_000, secretStamp: remoteSecretStamp("secret") },
});

for (const away of [false, true]) {
  test(`the phone learns what ${away ? "a remote" : "a library"} film speaks when only its listing says so`, async (t) => {
    const media = phoneMedia({ audioTracks: [{ index: 0, codec: "aac", channels: 2 }] });
    const harness = await mount({
      media,
      inspect: async () => media,
      source: { url: away ? sealed() : `file://${SOURCE}`, addonKey: "addon", title: "🔊 CZ", behaviorHints: { videoSize: 11 } },
    });
    t.after(harness.close);
    const response = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } });
    assert.equal(response.status, 201, await response.clone().text());
    const body = await response.json() as { converted: boolean; playback: { audioTracks: unknown[] } };
    assert.equal(body.converted, false);
    assert.deepEqual(body.playback.audioTracks, [{ index: 0, codec: "aac", channels: 2, language: "cs" }]);
  });
}

for (const away of [false, true]) {
  test(`the phone learns that its viewer understands ${away ? "a remote" : "a library"} film nothing else names`, async (t) => {
    const media = phoneMedia({ audioTracks: [{ index: 0, codec: "aac", channels: 2 }] });
    const harness = await mount({
      media,
      inspect: async () => media,
      source: { url: away ? sealed() : `file://${SOURCE}`, addonKey: "addon", title: "Film", behaviorHints: { videoSize: 11 } },
      understood: (userId) => new Set(userId === ADA_ID ? [0] : []),
    });
    t.after(harness.close);
    const response = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } });
    assert.equal(response.status, 201, await response.clone().text());
    const body = await response.json() as { playback: { audioTracks: unknown[] } };
    assert.deepEqual(body.playback.audioTracks, [{ index: 0, codec: "aac", channels: 2, said: true }]);
  });
}

test("fit apple refuses a source that an iPhone cannot play", async (t) => {
  const harness = await mount({
    media: phoneMedia({ video: { codec: "vp9", profile: "Profile 0", pixelFormat: "yuv420p" } }),
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-download", {
    method: "POST",
    user: "ada",
    body: { title: "Film", fit: "apple" },
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.pocketUnplayable");
  assert.equal(harness.tickets.size, 0);
});

// The fake FFmpeg below is a #! script, which Windows cannot start.
const box = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
/** The beginning of an MP4 whose picture goes by this name. */
const mp4Header = (name: string) => Buffer.concat([
  box("ftyp", Buffer.from("iso5")),
  ["stbl", "minf", "mdia", "trak", "moov"].reduce((inside, type) => box(type, inside),
    box("stsd", Buffer.concat([Buffer.alloc(8), box(name, Buffer.alloc(8))]))),
]);

const FAKE_FFMPEG_UNSUPPORTED = process.platform === "win32" ? "a #! script is not an executable on Windows" : false;

test("a device HLS transfer gives FFmpeg only an internal proxied URL and releases its claim", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const addonUrl = "http://127.0.0.1:1/private/master.m3u8?token=addon-secret";
  const harness = await mount({
    source: {
      url: addonUrl,
      behaviorHints: { proxyHeaders: { request: { Authorization: "Bearer addon-secret" } } },
    },
  });
  t.after(harness.close);
  const directory = await mkdtemp(path.join(tmpdir(), "device-ffmpeg-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg");
  const logFile = path.join(directory, "ffmpeg-args.jsonl");
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_FFMPEG_LOG, JSON.stringify(args) + "\\n");
if (args.includes("-h")) process.stdout.write("extension_picky");
else process.stdout.write("assembled");
`, { mode: 0o755 });
  const previousFfmpeg = process.env.FFMPEG_PATH;
  const previousLog = process.env.FAKE_FFMPEG_LOG;
  const previousPrivate = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.FFMPEG_PATH = ffmpeg;
  process.env.FAKE_FFMPEG_LOG = logFile;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => {
    if (previousFfmpeg === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previousFfmpeg;
    if (previousLog === undefined) delete process.env.FAKE_FFMPEG_LOG; else process.env.FAKE_FFMPEG_LOG = previousLog;
    if (previousPrivate === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = previousPrivate;
  });

  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: { title: "Movie" } });
  const { url } = await minted.json() as { url: string };
  const response = await api(harness.base, url, { user: "bob" });
  assert.equal(await response.text(), "assembled");

  const invocations = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  const args = invocations.find((item) => item.includes("-i"));
  assert.ok(args);
  const input = args[args.indexOf("-i") + 1]!;
  assert.match(input, /^http:\/\/127\.0\.0\.1:\d+\/api\/media\/[A-Za-z0-9_-]{43}\?token=[a-f0-9]+$/);
  assert.equal(input.includes("addon-secret"), false);
  assert.equal(args.includes("-headers"), false);
  assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "http,tcp,crypto");

  await settle();
  const resourceId = new URL(input).pathname.split("/").pop()!;
  assert.throws(() => mediaResources.get(resourceId, undefined, "media", true), { status: 404 });
});

/** What FFmpeg writes when a list of samples outgrew its buffer, after some of the film. */
const BROKEN_FILM = `
const box = (type, size, body) => { const bytes = Buffer.alloc(body + 8); bytes.writeUInt32BE(size, 0); bytes.write(type, 4, "latin1"); return bytes; };
const head = [box("ftyp", 28, 20), box("moov", 108, 100)];
const broken = [box("moof", 0, 100), Buffer.alloc(3000)];
`;
const fakeFfmpeg = async (t: TestContext, program: string) => {
  const directory = await mkdtemp(path.join(tmpdir(), "device-ffmpeg-fake-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg");
  const runs = path.join(directory, "runs.jsonl");
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
if (process.argv.includes("-h")) {
  process.stdout.write("extension_picky");
  process.exit(0);
}
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(runs)}, JSON.stringify({ pid: process.pid, args }) + "\\n");
${BROKEN_FILM}
${program}
`, { mode: 0o755 });
  const before = { FFMPEG_PATH: process.env.FFMPEG_PATH, ALLOW_PRIVATE_ADDONS: process.env.ALLOW_PRIVATE_ADDONS };
  Object.assign(process.env, { FFMPEG_PATH: ffmpeg, ALLOW_PRIVATE_ADDONS: "1" });
  t.after(() => {
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  return async () => (await readFile(runs, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { pid: number; args: string[] });
};
const runs = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };

for (const [name, program, slow] of [
  ["while FFmpeg goes on", "process.stdout.write(Buffer.concat([...head, ...broken])); setInterval(() => {}, 1000);", 0],
  // The end waits behind what the device has not taken, and FFmpeg is done by then.
  ["in what FFmpeg left behind", `
const pieces = [...head, ...Array.from({ length: 3 }, () => box("mdat", 30000, 29992)), Buffer.concat(broken)];
const next = () => { process.stdout.write(pieces.shift()); if (pieces.length) setTimeout(next, 30); };
next();`, 600],
] as const) test(`a playlist whose film comes out broken ${name} ends the download and gives everything back`, { skip: FAKE_FFMPEG_UNSUPPORTED, timeout: 20_000 }, async (t) => {
  const started = await fakeFfmpeg(t, program);
  const harness = await mount({ slow, source: { url: "http://127.0.0.1:1/private/master.m3u8" } });
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: { title: "Movie" } });
  const { url } = await minted.json() as { url: string };
  const request = get(`${harness.base}${url}`, { headers: { "x-user": "bob" } });
  const left = new Promise<string>((resolve) => {
    request.on("error", () => resolve("cut"));
    request.on("response", (response) => {
      if (response.statusCode !== 200) return resolve("refused");
      response.on("error", () => undefined);
      response.on("close", () => resolve(response.complete ? "whole" : "cut"));
      response.resume();
    });
  });
  assert.notEqual(await left, "whole");
  const [{ pid, args }] = await started() as [{ pid: number; args: string[] }];
  const resourceId = new URL(args[args.indexOf("-i") + 1]!).pathname.split("/").pop()!;
  const held = () => { try { return Boolean(mediaResources.get(resourceId, undefined, "media", true)); } catch { return false; } };
  for (let attempt = 0; attempt < 100 && (held() || runs(pid)); attempt += 1) await settle();
  assert.equal(held(), false);
  assert.equal(runs(pid), false);
});

test("a device that leaves while FFmpeg ends gives its conversion back", { skip: FAKE_FFMPEG_UNSUPPORTED, timeout: 20_000 }, async (t) => {
  // The last piece still waits in the pipe, so FFmpeg is gone before its output is.
  const started = await fakeFfmpeg(t, `process.stdout.write(Buffer.concat([...head, ...Array.from({ length: 3 }, () => box("mdat", 65536, 65528))]));`);
  const harness = await mount({ slow: 5_000, source: { url: "http://127.0.0.1:1/private/master.m3u8" } });
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: { title: "Movie" } });
  const { url } = await minted.json() as { url: string };
  const request = get(`${harness.base}${url}`, { headers: { "x-user": "bob" } });
  request.on("error", () => undefined);
  const [response] = await once(request, "response") as [IncomingMessage];
  response.on("error", () => undefined);
  const [{ pid, args }] = await started() as [{ pid: number; args: string[] }];
  for (let attempt = 0; attempt < 200 && runs(pid); attempt += 1) await settle();
  assert.equal(runs(pid), false);
  const resourceId = new URL(args[args.indexOf("-i") + 1]!).pathname.split("/").pop()!;
  const held = () => { try { return Boolean(mediaResources.get(resourceId, undefined, "media", true)); } catch { return false; } };
  assert.equal(held(), true);
  request.destroy();
  for (let attempt = 0; attempt < 100 && held(); attempt += 1) await settle();
  assert.equal(held(), false);
});

for (const duration of [2, undefined]) test(`a copy ${duration ? "" : "of unknown length "}that comes out broken is made once more with short parts and never a third time, whatever link asks`, { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const started = await fakeFfmpeg(t, `
const { existsSync } = await import("node:fs");
const whole = args[args.indexOf("-min_frag_duration") + 1] === "0" && !existsSync(args[args.indexOf("-i") + 1] + ".never");
process.stdout.write(Buffer.concat([...head, box("moof", 108, 100), box("mdat", 1008, 1000)]));
if (!whole) setTimeout(() => process.stdout.write(Buffer.concat(broken)), 200);
`);
  const video = { ...phoneMedia().video!, frameRate: 24 };
  const harness = await mount({ media: phoneMedia({ container: "matroska,webm", size: 5_000, bitrate: 20_000, duration, video }) });
  t.after(harness.close);
  const mint = async () => {
    const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } });
    return await minted.json() as { url: string; size: number };
  };
  const ask = async (url: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${harness.base}${url}`, { headers: { "x-user": "ada", ...headers } });
    return { status: response.status, tag: response.headers.get("etag") ?? "", length: await response.arrayBuffer().then((bytes) => bytes.byteLength, () => -1) };
  };
  const shorts = async () => (await started()).map(({ args }) => args[args.indexOf("-min_frag_duration") + 1] === "0");
  const { url, size } = await mint();
  const first = await ask(url);
  assert.equal(first.length, -1);
  const second = await ask(url, { range: "bytes=100-", "if-range": first.tag });
  assert.equal(second.status, 200);
  assert.equal(second.length, duration ? size : 28 + 108 + 108 + 1008, "other bytes start from their beginning");
  if (duration) assert.notEqual(second.tag, first.tag);
  assert.equal((await ask((await mint()).url)).length, second.length);
  assert.deepEqual(await shorts(), [false, true, true], "a new link knows it too");

  const { args } = (await started())[0]!;
  const film = args[args.indexOf("-i") + 1]!;
  await writeFile(`${film}.never`, "");
  assert.equal((await ask((await mint()).url)).length, -1);
  assert.equal((await ask((await mint()).url)).status, 502);
  assert.equal((await ask(url)).status, 502);
  assert.equal((await started()).length, 4, "what is known to break is not tried again");
  await writeFile(film, "another film under the same name");
  assert.equal((await ask(url)).status, 200);
  assert.deepEqual((await shorts()).slice(4), [false], "another film starts anew");
});

test("a device HLS transfer with no FFmpeg output is killed and releases its claim", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const harness = await mount({ source: { url: "http://127.0.0.1:1/private/master.m3u8" } });
  t.after(harness.close);
  const directory = await mkdtemp(path.join(tmpdir(), "device-ffmpeg-stall-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg");
  const logFile = path.join(directory, "ffmpeg-args.jsonl");
  const pidFile = path.join(directory, "ffmpeg.pid");
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_FFMPEG_LOG, JSON.stringify(args) + "\\n");
if (args.includes("-h")) {
  process.stdout.write("extension_picky");
  process.exit(0);
}
writeFileSync(process.env.FAKE_FFMPEG_PID, String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const previousFfmpeg = process.env.FFMPEG_PATH;
  const previousLog = process.env.FAKE_FFMPEG_LOG;
  const previousPid = process.env.FAKE_FFMPEG_PID;
  const previousPrivate = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.FFMPEG_PATH = ffmpeg;
  process.env.FAKE_FFMPEG_LOG = logFile;
  process.env.FAKE_FFMPEG_PID = pidFile;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => {
    if (previousFfmpeg === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previousFfmpeg;
    if (previousLog === undefined) delete process.env.FAKE_FFMPEG_LOG; else process.env.FAKE_FFMPEG_LOG = previousLog;
    if (previousPid === undefined) delete process.env.FAKE_FFMPEG_PID; else process.env.FAKE_FFMPEG_PID = previousPid;
    if (previousPrivate === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = previousPrivate;
  });

  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: { title: "Movie" } });
  const { url } = await minted.json() as { url: string };
  const response = api(harness.base, url, { user: "bob" });
  for (let attempt = 0; attempt < 100 && !existsSync(pidFile); attempt += 1) await settle();
  assert.equal(existsSync(pidFile), true);
  const childPid = Number(await readFile(pidFile, "utf8"));
  t.mock.timers.tick(HLS_STALL_MS);
  const stalled = await response;
  assert.equal(stalled.status, 502);
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });

  const invocations = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  const args = invocations.find((item) => item.includes("-i"));
  assert.ok(args);
  const resourceId = new URL(args[args.indexOf("-i") + 1]!).pathname.split("/").pop()!;
  await settle();
  assert.throws(() => mediaResources.get(resourceId, undefined, "media", true), { status: 404 });
});

test("a fit conversion streams one MP4 without a length, ignores ranges, and its HEAD starts no FFmpeg", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "device-convert-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg");
  const logFile = path.join(directory, "ffmpeg-args.jsonl");
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_FFMPEG_LOG, JSON.stringify(args) + "\\n");
process.stdout.write(Buffer.from("${mp4Header("hev1").toString("base64")}", "base64"));
process.stdout.write("converted");
`, { mode: 0o755 });
  const previousFfmpeg = process.env.FFMPEG_PATH;
  const previousLog = process.env.FAKE_FFMPEG_LOG;
  process.env.FFMPEG_PATH = ffmpeg;
  process.env.FAKE_FFMPEG_LOG = logFile;
  t.after(() => {
    if (previousFfmpeg === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previousFfmpeg;
    if (previousLog === undefined) delete process.env.FAKE_FFMPEG_LOG; else process.env.FAKE_FFMPEG_LOG = previousLog;
  });

  const media = phoneMedia({
    container: "matroska,webm",
    video: { codec: "hevc", codecTag: "hev1", profile: "Main 10", pixelFormat: "yuv420p10le" },
    audioTracks: [
      { index: 0, codec: "aac", language: "en", channels: 2 },
      { index: 1, codec: "ac3", language: "cs", channels: 6 },
    ],
    subtitleTracks: [
      { index: 0, codec: "subrip", language: "cs", title: "Czech", forced: true },
      { index: 1, codec: "ass", language: "de" },
    ],
  });
  const harness = await mount({ media });
  t.after(harness.close);

  const minted = await api(harness.base, "/api/device-download", {
    method: "POST",
    user: "ada",
    body: { title: "Film", fit: "apple" },
  });
  assert.equal(minted.status, 201);
  const body = await minted.json() as { url: string; filename: string; converted: boolean; size: number };
  assert.equal(body.filename, "Some Movie.mp4");
  assert.equal(body.converted, true);
  assert.equal(body.size, Buffer.byteLength("movie bytes"));

  const head = await api(harness.base, body.url, { method: "HEAD", user: "ada" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), null);
  assert.equal(existsSync(logFile), false, "HEAD does not start FFmpeg");

  const response = await fetch(`${harness.base}${body.url}`, {
    headers: { "x-user": "ada", range: "bytes=0-3" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "video/mp4");
  assert.equal(response.headers.get("content-length"), null);
  assert.equal(response.headers.get("content-range"), null);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([mp4Header("hvc1"), Buffer.from("converted")]), "a phone plays HEVC only as hvc1");
  await settle();
  assert.equal(harness.transfers.list({ id: ADA_ID, role: "admin" })[0]?.app, true, "the app lists its own films itself");

  const invocations = (await readFile(logFile, "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line) as string[]);
  assert.equal(invocations.length, 1);
  const args = invocations[0]!;
  const input = args[args.indexOf("-i") + 1]!;
  assert.equal(path.isAbsolute(input), true);
  assert.deepEqual(args.slice(args.indexOf("-f"), args.indexOf("-f") + 4), ["-f", "matroska", "-protocol_whitelist", "file,pipe"]);
  assert.equal(args[args.indexOf("-tag:v") + 1], "hev1");
  assert.equal(args[args.indexOf("-map") + 1], "0:v:0");
  assert.ok(args.includes("0:a:1"));
  assert.equal(args[args.indexOf("-b:a:0") + 1], "448k");
  assert.equal(args[args.indexOf("-c:s") + 1], "mov_text");
  assert.ok(args.includes("language=cze"));
  assert.equal(args.at(-1), "pipe:1");
});

test("a device that stops reading and leaves gives its conversion back", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const harness = await mount({ source: { url: "http://127.0.0.1:1/private/master.m3u8" } });
  t.after(harness.close);
  const directory = await mkdtemp(path.join(tmpdir(), "device-ffmpeg-left-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg");
  const inputFile = path.join(directory, "input");
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("-h")) {
  process.stdout.write("extension_picky");
  process.exit(0);
}
writeFileSync(${JSON.stringify(inputFile)}, args[args.indexOf("-i") + 1]);
const more = () => { while (process.stdout.write(Buffer.alloc(1024 * 1024))); process.stdout.once("drain", more); };
more();
`, { mode: 0o755 });
  const previous = { FFMPEG_PATH: process.env.FFMPEG_PATH, ALLOW_PRIVATE_ADDONS: process.env.ALLOW_PRIVATE_ADDONS };
  Object.assign(process.env, { FFMPEG_PATH: ffmpeg, ALLOW_PRIVATE_ADDONS: "1" });
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });

  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "bob", body: { title: "Movie" } });
  const { url } = await minted.json() as { url: string };
  const request = get(`${harness.base}${url}`, { headers: { "x-user": "bob" } });
  request.on("error", () => undefined);
  const [response] = await once(request, "response") as [IncomingMessage];
  response.on("error", () => undefined);
  response.pause();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const resourceId = new URL(await readFile(inputFile, "utf8")).pathname.split("/").pop()!;
  assert.ok(mediaResources.get(resourceId, undefined, "media", true));
  request.destroy();
  const held = () => { try { return Boolean(mediaResources.get(resourceId, undefined, "media", true)); } catch { return false; } };
  for (let attempt = 0; attempt < 100 && held(); attempt += 1) await settle();
  assert.equal(held(), false);
});

test("a conversion of a known length goes on from the byte the phone has, and starts over for a changed file", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "device-resume-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg");
  await writeFile(ffmpeg, `#!/usr/bin/env node
process.stdout.write("converted ".repeat(500));
`, { mode: 0o755 });
  const previous = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = ffmpeg;
  t.after(() => { if (previous === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous; });
  const harness = await mount({ media: phoneMedia({ container: "matroska,webm", size: 5_000, duration: 2 }) });
  t.after(harness.close);

  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } });
  const { url, size } = await minted.json() as { url: string; size: number };
  const get = (headers: Record<string, string>, method = "GET") => fetch(`${harness.base}${url}`, { method, headers: { "x-user": "ada", ...headers } });
  const head = await get({}, "HEAD");
  assert.equal(head.headers.get("content-length"), String(size));
  const first = await get({});
  const tag = first.headers.get("etag")!;
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("accept-ranges"), "bytes");
  const whole = Buffer.from(await first.arrayBuffer());
  assert.equal(whole.length, size);
  assert.equal(whole.toString("latin1", 0, 5_000), "converted ".repeat(500));

  const rest = await get({ range: "bytes=1234-", "if-range": tag });
  assert.equal(rest.status, 206);
  assert.equal(rest.headers.get("content-range"), `bytes 1234-${size - 1}/${size}`);
  assert.ok(Buffer.from(await rest.arrayBuffer()).equals(whole.subarray(1234)));

  const other = await get({ range: "bytes=1234-", "if-range": '"another"' });
  assert.equal(other.status, 200);
  assert.equal((await other.arrayBuffer()).byteLength, size);
  assert.equal((await get({ range: `bytes=${size}-` })).status, 416);
});

test("a film an add-on sends unchanged goes on after a broken connection, and starts over when it is another one", async (t) => {
  let film = Buffer.from("abcdefghij".repeat(100));
  const ranges: Array<string | undefined> = [];
  const upstream = createServer((req, res) => {
    ranges.push(req.headers.range);
    const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(from ? 206 : 200, {
      "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": film.length - from,
      ...(from ? { "content-range": `bytes ${from}-${film.length - 1}/${film.length}` } : {}),
    });
    res.end(film.subarray(from));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const previous = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => {
    upstream.close();
    if (previous === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = previous;
  });
  const harness = await mount({ source: { url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/film.mp4`, addonKey: "addon" } });
  t.after(harness.close);
  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film" } });
  const { url } = await minted.json() as { url: string };
  const get = (headers: Record<string, string> = {}) => fetch(`${harness.base}${url}`, { headers: { "x-user": "ada", ...headers } });

  const first = await get();
  const tag = first.headers.get("etag")!;
  assert.match(tag, /^"[\w-]{27}"$/);
  await first.text();
  const rest = await get({ range: "bytes=990-", "if-range": tag });
  assert.equal(rest.status, 206);
  assert.equal(rest.headers.get("etag"), tag);
  assert.equal(await rest.text(), "abcdefghij");

  film = Buffer.from("another film");
  const other = await get({ range: "bytes=5-", "if-range": tag });
  assert.equal(other.status, 200);
  assert.equal(await other.text(), "another film");
  assert.deepEqual(ranges, [undefined, "bytes=990-", "bytes=5-", undefined]);
});

/** A source out in the world whose film, version and answer can be changed under a ticket. */
const sourceServer = async (t: { after(work: () => unknown): void }) => {
  const at = { film: Buffer.alloc(0), headers: {} as Record<string, string>, down: false, whole: false, hold: undefined as Promise<void> | undefined, ranges: [] as Array<string | undefined> };
  const server = createServer((req, res) => void (async () => {
    at.ranges.push(req.headers.range);
    await at.hold;
    if (at.down) return void res.destroy();
    if (at.whole) return void res.writeHead(200, { "content-length": at.film.length, ...at.headers }).end(at.film);
    const asked = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const from = Number(asked?.[1] ?? 0), to = asked?.[2] ? Number(asked[2]) + 1 : at.film.length;
    if (asked && from >= at.film.length) return void res.writeHead(416, { "content-range": `bytes */${at.film.length}` }).end();
    res.writeHead(asked ? 206 : 200, {
      "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": to - from, ...at.headers,
      ...(asked ? { "content-range": `bytes ${from}-${to - 1}/${at.film.length}` } : {}),
    }).end(at.film.subarray(from, to));
  })());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previous = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => {
    server.closeAllConnections();
    server.close();
    if (previous === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = previous;
  });
  return { at, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` };
};

test("a transfer never goes on in another film of the same length, nor past the end of a shorter one", async (t) => {
  const { at, url: source } = await sourceServer(t);
  at.film = Buffer.from("a".repeat(1_000));
  at.headers = { etag: '"one"', "last-modified": "Mon, 01 Dec 2025 10:00:00 GMT" };
  const harness = await mount({ source: { url: source, addonKey: "addon" } });
  t.after(harness.close);
  const { url } = await (await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film" } })).json() as { url: string };
  const get = (headers: Record<string, string> = {}) => fetch(`${harness.base}${url}`, { headers: { "x-user": "ada", ...headers } });
  const first = await get();
  await first.text();
  const tag = first.headers.get("etag")!;
  assert.equal((await get({ range: "bytes=400-", "if-range": tag })).status, 206);

  at.film = Buffer.from("b".repeat(1_000));
  for (const headers of [{ etag: '"two"', "last-modified": "Mon, 01 Dec 2025 10:00:00 GMT" }, { etag: '"one"', "last-modified": "Tue, 02 Dec 2025 10:00:00 GMT" }]) {
    at.headers = headers;
    const other = await get({ range: "bytes=400-", "if-range": tag });
    assert.equal(other.status, 200);
    assert.equal(await other.text(), "b".repeat(1_000));
  }

  at.film = Buffer.from("short");
  const shorter = await get({ range: "bytes=400-", "if-range": tag });
  assert.equal(shorter.status, 200);
  assert.equal(await shorter.text(), "short");
});

test("a conversion of a far source goes on only while the source is the same, and starts nothing for a device that left", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const { at, url: source } = await sourceServer(t);
  at.film = Buffer.alloc(5_000);
  at.headers = { etag: '"one"' };
  const directory = await mkdtemp(path.join(tmpdir(), "device-far-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg"), text = path.join(directory, "text"), runs = path.join(directory, "runs");
  await writeFile(runs, "");
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(runs)}, "x");
process.stdout.write(readFileSync(${JSON.stringify(text)}));
`, { mode: 0o755 });
  const previous = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = ffmpeg;
  t.after(() => { if (previous === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous; });
  const media = phoneMedia({ container: "matroska,webm", size: 5_000, duration: 2 });
  const harness = await mount({ source: { url: source, addonKey: "addon" }, inspect: async () => media });
  t.after(harness.close);
  const { url, size } = await (await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } })).json() as { url: string; size: number };
  const get = (headers: Record<string, string> = {}, signal?: AbortSignal) => fetch(`${harness.base}${url}`, { headers: { "x-user": "ada", ...headers }, ...(signal ? { signal } : {}) });

  await writeFile(text, "a".repeat(5_000));
  const first = await get();
  const tag = first.headers.get("etag")!, whole = Buffer.from(await first.arrayBuffer());
  assert.equal(whole.length, size);
  const rest = await get({ range: "bytes=1234-", "if-range": tag });
  assert.equal(rest.status, 206);
  assert.ok(Buffer.from(await rest.arrayBuffer()).equals(whole.subarray(1234)));

  at.headers = { etag: '"two"' };
  await writeFile(text, "b".repeat(5_000));
  const other = await get({ range: "bytes=1234-", "if-range": tag });
  assert.equal(other.status, 200);
  assert.equal(Buffer.from(await other.arrayBuffer()).toString("latin1", 0, 5_000), "b".repeat(5_000));

  at.headers = {};
  at.down = true;
  const unknown = await get({ range: "bytes=1234-", "if-range": other.headers.get("etag")! });
  assert.equal(unknown.status, 200, "a source that says nothing of itself is not gone on with");
  assert.equal(unknown.headers.get("etag"), null);
  await unknown.arrayBuffer();

  at.down = false;
  at.headers = { etag: '"three"' };
  at.whole = true;
  const steady = await get();
  await steady.arrayBuffer();
  const later = await get({ range: "bytes=1234-", "if-range": steady.headers.get("etag")! });
  assert.equal(later.status, 206, "a source without ranges still says which version it has");
  await later.arrayBuffer();
  at.whole = false;
  let go = () => {};
  at.hold = new Promise((resolve) => { go = resolve; });
  const before = (await readFile(runs, "utf8")).length, asks = at.ranges.length, leaving = new AbortController();
  const left = get({}, leaving.signal).catch(() => undefined);
  while (at.ranges.length === asks) await settle();
  leaving.abort();
  await left;
  await settle();
  go();
  await settle();
  await settle();
  assert.equal((await readFile(runs, "utf8")).length, before);
});

test("a film replaced while its conversion waited for a turn starts over, and one without a version is never gone on with", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const { at, url: source } = await sourceServer(t);
  at.film = Buffer.alloc(20_000_000);
  at.headers = { etag: '"one"' };
  const directory = await mkdtemp(path.join(tmpdir(), "device-turn-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg"), text = path.join(directory, "text");
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { readFileSync } from "node:fs";
process.stdout.write(readFileSync(${JSON.stringify(text)}, "utf8").repeat(20_000_000));
`, { mode: 0o755 });
  const previous = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = ffmpeg;
  t.after(() => { if (previous === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous; });
  const media = phoneMedia({ container: "matroska,webm", size: 20_000_000, duration: 2 });
  const harness = await mount({ source: { url: source, addonKey: "addon" }, inspect: async () => media });
  t.after(harness.close);
  const ticket = async () => (await (await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } })).json() as { url: string }).url;
  const get = (url: string, headers: Record<string, string> = {}) => fetch(`${harness.base}${url}`, { headers: { "x-user": "ada", ...headers } });
  const letter = async (response: Response) => {
    const reader = response.body!.getReader(), { value } = await reader.read();
    return { letter: String.fromCharCode(value![0]!), leave: async () => { await reader.cancel(); await settle(); } };
  };

  await writeFile(text, "a");
  const url = await ticket(), first = await get(url), tag = first.headers.get("etag")!;
  await first.arrayBuffer();
  const busy = await Promise.all([1, 2, 3].map(async () => letter(await get(await ticket()))));
  const waiting = get(url, { range: "bytes=1000-", "if-range": tag });
  for (let turn = 0; turn < 10; turn++) await settle();
  at.headers = { etag: '"two"' };
  await writeFile(text, "b");
  for (const one of busy) await one.leave();
  const answer = await waiting;
  assert.equal(answer.status, 200);
  assert.notEqual(answer.headers.get("etag"), tag);
  assert.equal(answer.headers.get("content-range"), null);
  const started = await letter(answer);
  assert.equal(started.letter, "b");
  await started.leave();

  at.down = true;
  const unknown = await ticket(), before = await letter(await get(unknown));
  assert.equal(before.letter, "b");
  await before.leave();
  await writeFile(text, "c");
  const after = await letter(await get(unknown));
  assert.equal(after.letter, "c");
  await after.leave();
  harness.tickets.clear();
});

test("what is made of a media server's film outlives a short silence of the server, but not a refusal", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "device-held-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg"), runs = path.join(directory, "runs");
  await writeFile(ffmpeg, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(runs)}, "x");
process.stdout.write("a".repeat(20_000_000));
`, { mode: 0o755 });
  const previous = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = ffmpeg;
  t.after(() => { if (previous === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous; });
  const media = phoneMedia({ container: "matroska,webm", size: 20_000_000, duration: 2 });
  const sealed = sealRemoteContent({
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
    connectionId: "mconn_00000000000000000000000000000000", libraryId: "rlib_00000000000000000000000000000000",
    generation: 1, mediaSourceId: "v1",
    owner: { userId: ADA_ID, sid: "sid-ada", expiresAt: Date.now() + 60_000, secretStamp: remoteSecretStamp("secret") },
  });
  let answer: () => Promise<Response> = async () => new Response("x", { status: 206, headers: { "content-range": "bytes 0-0/20000000", etag: '"one"' } });
  const harness = await mount({
    source: { url: sealed, addonKey: "addon" }, inspect: async () => media, open: () => answer(),
  });
  t.after(harness.close);
  const { url } = await (await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } })).json() as { url: string };
  const get = (headers: Record<string, string> = {}, method = "GET") => fetch(`${harness.base}${url}`, { method, headers: { "x-user": "ada", ...headers } });
  const part = async (response: Response) => {
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    await settle();
  };
  const first = await get();
  const tag = first.headers.get("etag")!;
  await part(first);

  answer = async () => { throw new MediaServerError("timeout", "silent"); };
  assert.equal((await get({}, "HEAD")).status, 200);
  const again = await get({ range: "bytes=1000-", "if-range": tag });
  assert.equal(again.status, 206);
  assert.equal(again.headers.get("etag"), tag);
  await part(again);
  assert.equal(await readFile(runs, "utf8"), "x", "the same conversion goes on");
  const other = await get({ range: "bytes=1000-", "if-range": '"another"' });
  assert.equal(other.status, 200);
  assert.equal(other.headers.get("etag"), null, "what starts anew says nothing of a version nobody has seen");
  await part(other);

  answer = async () => { throw new ResourceError(404, "RESOURCE_NOT_FOUND"); };
  assert.equal((await get({ range: "bytes=1000-", "if-range": tag })).status, 404);
  answer = async () => { throw new MediaServerError("forbidden", "x"); };
  assert.equal((await get({ range: "bytes=1000-", "if-range": tag })).status, 404);
  answer = async () => { throw new MediaServerError("unavailable", "gone", 410); };
  assert.notEqual((await get({ range: "bytes=1000-", "if-range": tag })).status, 206, "gone is not silent");
  harness.tickets.clear();
});

test("a media server's own original is looked at and converted through an entry bound to the account", { skip: FAKE_FFMPEG_UNSUPPORTED }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "device-remote-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ffmpeg = path.join(directory, "ffmpeg");
  await writeFile(ffmpeg, `#!/usr/bin/env node
process.stdout.write(process.argv.slice(2).join(" "));
`, { mode: 0o755 });
  const previous = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = ffmpeg;
  t.after(() => { if (previous === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous; });

  const sealed = sealRemoteContent({
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
    connectionId: "mconn_00000000000000000000000000000000", libraryId: "rlib_00000000000000000000000000000000",
    generation: 1, mediaSourceId: "v1",
    owner: { userId: ADA_ID, sid: "sid-ada", expiresAt: Date.now() + 60_000, secretStamp: remoteSecretStamp("secret") },
  });
  const seen: string[] = [];
  let allowed = true;
  const harness = await mount({
    source: { url: sealed, addonKey: "addon" },
    inspect: async (stream) => { seen.push(mediaResources.path(stream)); return phoneMedia({ container: "matroska,webm" }); },
    layout: async (stream) => { seen.push(mediaResources.path(stream)); return "unknown"; },
    deviceInput: (stream) => mediaResources.path(stream),
    download: async () => { if (!allowed) throw new MediaServerError("forbidden", "x"); },
  });
  t.after(harness.close);

  const minted = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } });
  const body = await minted.json() as { url: string; converted: boolean };
  assert.equal(minted.status, 201, JSON.stringify(body));
  assert.equal(body.converted, true);
  assert.equal(seen.length, 2);
  assert.throws(() => mediaResources.get(seen[0]!.split("/").pop()!, undefined, "media", true), { status: 404 });

  const words = await (await api(harness.base, body.url, { user: "ada" })).text();
  const input = /-f matroska -i \/api\/media\/(\S+)/.exec(words);
  assert.ok(input, words);
  await settle();
  assert.throws(() => mediaResources.get(input[1]!, undefined, "media", true), { status: 404 });

  allowed = false;
  assert.equal((await api(harness.base, body.url, { user: "ada" })).status, 404);
});

test("a film in the library that turns out to be a playlist is not converted", async (t) => {
  const harness = await mount({ media: phoneMedia({ container: "hls" }) });
  t.after(harness.close);
  const response = await api(harness.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film", fit: "apple" } });
  assert.equal(response.status, 409);
  assert.equal(harness.tickets.size, 0);
});

test("POST /api/device-source prefers the caller's own visible library copy", async (t) => {
  const harness = await mount({
    admission: rulesSnapshot,
    localCopyForDevice: async () => ({ path: "Films/Heat.mkv", libraryId: "lib_00000001" }),
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-source", {
    method: "POST",
    user: "bob",
    body: { type: "movie", videoId: "tt0113277", profile: { profileId: "balanced", revision: 1 } },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { kind: "library", path: "Films/Heat.mkv" });
  assert.deepEqual(harness.resolverCalls, []);
});

test("POST /api/device-source has the device permission and accepts only the rules template", async (t) => {
  const harness = await mount({ admission: rulesSnapshot });
  t.after(harness.close);
  const request = () => api(harness.base, "/api/device-source", {
    method: "POST",
    user: "bob",
    body: { type: "movie", videoId: "tt0113277", profile: { profileId: "balanced", revision: 1 } },
  });

  harness.permissions.downloadToDevice = false;
  const refused = await request();
  assert.equal(refused.status, 403);
  assert.equal((await refused.json() as { messageKey?: string }).messageKey, "err.downloadDeviceNotAllowed");
  harness.permissions.downloadToDevice = true;

  const other = await mount({
    admission: () => ({
      ...rulesSnapshot(),
      profile: { id: "recommended", revision: 1, template: "recommended" },
    }),
  });
  t.after(other.close);
  const unsupported = await api(other.base, "/api/device-source", {
    method: "POST",
    user: "bob",
    body: { type: "movie", videoId: "tt0113277", profile: { profileId: "recommended", revision: 1 } },
  });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json() as { messageKey?: string }).messageKey, "err.sourceProfileOperationUnavailable");
});

test("POST /api/device-source chooses the preferred usable device rules when profile is absent or null", async (t) => {
  const preferred = "00000000-0000-4000-8000-000000000201";
  const localCopy = async () => ({ path: "Films/Heat.mkv", libraryId: "lib_00000001" });
  const harness = await mount({
    admission: rulesSnapshot,
    localCopyForDevice: localCopy,
    profiles: [storedRulesProfile(preferred, 7), storedRulesProfile(SOURCE_PROFILE_IDS.balanced, 4)],
    preferredProfile: preferred,
    sourceProviders: true,
  });
  t.after(harness.close);

  for (const profile of [undefined, null]) {
    const response = await api(harness.base, "/api/device-source", {
      method: "POST",
      user: "bob",
      body: {
        type: "movie",
        videoId: "tt0113277",
        ...(profile === undefined ? {} : { profile }),
      },
    });
    assert.equal(response.status, 200);
  }
  assert.deepEqual(harness.materialized.map(({ reference }) => reference), [
    { profileId: preferred, revision: 7 },
    { profileId: preferred, revision: 7 },
  ]);
});

test("POST /api/device-source uses balanced, then the first usable rules, when the preferred one does not fit", async (t) => {
  const preferred = "00000000-0000-4000-8000-000000000202";
  const first = "00000000-0000-4000-8000-000000000203";
  const second = "00000000-0000-4000-8000-000000000204";
  const localCopy = async () => ({ path: "Films/Heat.mkv", libraryId: "lib_00000001" });
  const request = (harness: Harness) => api(harness.base, "/api/device-source", {
    method: "POST",
    user: "bob",
    body: { type: "movie", videoId: "tt0113277", profile: null },
  });

  const withBalanced = await mount({
    admission: rulesSnapshot,
    localCopyForDevice: localCopy,
    profiles: [
      storedRulesProfile(preferred, 2, true),
      storedRulesProfile(SOURCE_PROFILE_IDS.balanced, 6),
    ],
    preferredProfile: preferred,
    sourceProviders: true,
  });
  t.after(withBalanced.close);
  assert.equal((await request(withBalanced)).status, 200);
  assert.deepEqual(withBalanced.materialized[0]?.reference, {
    profileId: SOURCE_PROFILE_IDS.balanced,
    revision: 6,
  });

  const withoutBalanced = await mount({
    admission: rulesSnapshot,
    localCopyForDevice: localCopy,
    profiles: [storedRulesProfile(first, 3), storedRulesProfile(second, 5)],
    sourceProviders: true,
  });
  t.after(withoutBalanced.close);
  assert.equal((await request(withoutBalanced)).status, 200);
  assert.deepEqual(withoutBalanced.materialized[0]?.reference, { profileId: first, revision: 3 });
});

test("POST /api/device-source uses the same refusal as an unusable profile when no default fits", async (t) => {
  const harness = await mount({
    profiles: [storedRulesProfile(SOURCE_PROFILE_IDS.balanced, 1, true)],
    preferredProfile: SOURCE_PROFILE_IDS.balanced,
    sourceProviders: true,
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-source", {
    method: "POST",
    user: "bob",
    body: { type: "movie", videoId: "tt0113277" },
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.sourceProfileOperationUnavailable");
  assert.deepEqual(harness.materialized, []);
});

test("POST /api/device-source still refuses malformed profiles after default selection was added", async (t) => {
  const harness = await mount({
    admission: () => { throw new SourceAdmissionValidationError(); },
    profiles: [storedRulesProfile(SOURCE_PROFILE_IDS.balanced)],
    sourceProviders: true,
  });
  t.after(harness.close);

  for (const profile of [{}, false, 0, "", []]) {
    const response = await api(harness.base, "/api/device-source", {
      method: "POST",
      user: "bob",
      body: { type: "movie", videoId: "tt0113277", profile },
    });
    assert.equal(response.status, 400, JSON.stringify(profile));
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidSourceProfileReference");
  }
  assert.equal(harness.materialized.length, 5);
});

test("POST /api/device-source checks the device right before choosing a default profile", async (t) => {
  const harness = await mount({
    profiles: [],
    sourceProviders: true,
  });
  t.after(harness.close);
  harness.permissions.downloadToDevice = false;

  const response = await api(harness.base, "/api/device-source", {
    method: "POST",
    user: "bob",
    body: { type: "movie", videoId: "tt0113277", profile: null },
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.downloadDeviceNotAllowed");
  assert.deepEqual(harness.materialized, []);
});

test("POST /api/device-source skips a source that will not fit and publishes the chosen one", async (t) => {
  const bad = { addonKey: "one", url: "https://media.example/film.avi", name: "Unplayable copy" };
  const good = {
    addonKey: "one", url: "https://media.example/film.mp4", name: "Playable copy",
    subtitles: [{ url: "https://media.example/film.en.srt", lang: "en" }],
  };
  const subtitle = {
    addonKey: "subs",
    url: "https://subs.example/film.cs.srt",
    lang: "cs",
    addonName: "Subtitles",
  };
  let calls = 0;
  const harness = await mount({
    admission: rulesSnapshot,
    resolveSource: async () => {
      calls += 1;
      return calls === 1 ? selected(bad) : selected(good, subtitle);
    },
    inspect: async (stream) => stream.url === bad.url
      ? phoneMedia({ container: "avi" })
      : phoneMedia(),
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-source", {
    method: "POST",
    user: "ada",
    body: { type: "movie", videoId: "tt0113277", profile: { profileId: "balanced", revision: 1 } },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    kind: "stream";
    stream: { sourceId: string; addonName?: string; subtitles: Array<{ lang?: string }> };
    subtitles: Array<{ subtitleId: string; lang?: string; addonName?: string }>;
  };
  assert.equal(body.kind, "stream");
  assert.equal(body.stream.addonName, undefined, "the public stream has the same redacted shape as /api/streams");
  assert.deepEqual(body.stream.subtitles.map((item) => item.lang), ["en"], "subtitles that came with the source stay with it");
  assert.equal(body.subtitles.length, 1);
  assert.equal(body.subtitles[0]!.lang, "cs");
  assert.match(body.subtitles[0]!.subtitleId, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(harness.resolverCalls.map((call) => call.tried), [[], [bad.url]]);

  const stored = mediaResources.get(body.stream.sourceId, ADA.sid, "source").stream;
  assert.equal(stored.url, good.url);
  assert.equal(mediaResources.get(body.subtitles[0]!.subtitleId, ADA.sid, "subtitle").stream.url, subtitle.url);
});

test("POST /api/device-source passes over a source whose real size breaks the rule", async (t) => {
  const GB = 1_000_000_000;
  const ask = async (bytes: { min?: number; max?: number }, found: MediaInfo[], address = (index: number) => `https://media.example/${index}.mp4`) => {
    let calls = 0;
    const looked: string[] = [];
    const harness = await mount({
      admission: () => ({ ...rulesSnapshot(), policy: { constraints: { bytes } } as SourceAdmissionSnapshotV1["policy"] }),
      resolveSource: async () => calls < found.length
        ? selected({ addonKey: "one", url: address(++calls) })
        : { status: "noMatch" } as unknown as RulesProfileResolution,
      inspect: async (stream) => { looked.push(stream.url!); return found[calls - 1]!; },
    });
    t.after(harness.close);
    const response = await api(harness.base, "/api/device-source", {
      method: "POST",
      user: "ada",
      body: { type: "series", videoId: "tt0903747:1:1", profile: { profileId: "balanced", revision: 1 } },
    });
    const body = await response.json() as { stream?: { sourceId: string }; messageKey?: string };
    const chosen = body.stream && mediaResources.get(body.stream.sourceId, ADA.sid, "source").stream.url;
    return { status: response.status, chosen, messageKey: body.messageKey, looked, tried: harness.resolverCalls.at(-1)?.tried };
  };

  const large = await ask({ max: 4 * GB }, [phoneMedia({ size: 4.4 * GB }), phoneMedia({ size: 3 * GB })]);
  assert.equal(large.chosen, "https://media.example/2.mp4");
  assert.deepEqual(large.tried, ["https://media.example/1.mp4"]);

  const small = await ask({ min: 2 * GB }, [phoneMedia({ size: 1 * GB }), phoneMedia({ size: 3 * GB })]);
  assert.equal(small.chosen, "https://media.example/2.mp4");

  const none = await ask({ max: 4 * GB }, [phoneMedia({ size: 5 * GB })]);
  assert.equal(none.status, 404);
  assert.equal(none.messageKey, "err.noMatchingSource");

  for (const size of [4 * GB, undefined]) {
    const fits = await ask({ max: 4 * GB }, [phoneMedia(size === undefined ? {} : { size })]);
    assert.equal(fits.chosen, "https://media.example/1.mp4");
    assert.equal(fits.looked.length, 1, "a source that fits is looked at once and no other is asked");
  }

  // The size of a playlist is the length of a text, not of the film.
  const playlist = await ask({ min: 2 * GB }, [phoneMedia({ container: "hls", size: 1_200 })], () => "https://media.example/film.m3u8");
  assert.equal(playlist.chosen, "https://media.example/film.m3u8");
});

test("POST /api/device-source can publish a media-server copy selected by the rules", async (t) => {
  const remoteDownload = {
    schemaVersion: 1 as const,
    ownerUserId: ADA_ID,
    connectionId: `mconn_${"1".repeat(32)}`,
    libraryId: `rlib_${"2".repeat(32)}`,
    generation: 1,
    provider: "jellyfin" as const,
    serverId: "server-1",
    accountId: "account-1",
    itemId: "item-1",
    mediaSourceId: "v1",
  };
  const large = { ...remoteDownload, itemId: "item-0" };
  let inspected: StreamItem | undefined;
  const harness = await mount({
    admission: () => ({ ...rulesSnapshot(), policy: { constraints: { bytes: { max: 4_000_000_000 } } } as SourceAdmissionSnapshotV1["policy"] }),
    remoteLibraries: [{ id: remoteDownload.libraryId, remoteUuid: "remote-uuid" }],
    resolveSource: async ({ tried }) => ({
      status: "selected",
      remoteDownload: tried.length ? remoteDownload : large,
      stream: { name: "Remote copy", behaviorHints: { filename: "Remote.copy.mkv" } },
      resolution: { checkedCandidates: 1 },
      observations: {},
      searchStatus: "complete",
      retryable: false,
    } as unknown as RulesProfileResolution),
    inspect: async (stream) => {
      const first = inspected === undefined;
      inspected = stream;
      return phoneMedia({ size: first ? 5_000_000_000 : 3_000_000_000 });
    },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-source", {
    method: "POST",
    user: "ada",
    body: { type: "movie", videoId: "tt0113277", profile: { profileId: "balanced", revision: 1 } },
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text) as {
    kind: "stream";
    stream: { sourceId: string; provider?: string; remoteItem?: { itemId: string } };
    subtitles: unknown[];
  };
  assert.equal(body.kind, "stream");
  assert.equal(body.stream.provider, "jellyfin");
  assert.equal(body.stream.remoteItem?.itemId, "item-1", "the copy that is too large is passed over");
  assert.deepEqual(harness.resolverCalls.map((call) => call.tried), [[], [`remote:${remoteDownloadKey(large)}`]]);
  assert.deepEqual(body.subtitles, []);
  assert.match(inspected?.url ?? "", /^media-server:/);
  const stored = mediaResources.get(body.stream.sourceId, ADA.sid, "source").stream;
  assert.equal(stored.url, inspected?.url);
});

test("POST /api/device-source follows a budget cursor and gives up after five unsuitable sources", async (t) => {
  const cursor = { schemaVersion: 1, position: 2 };
  let calls = 0;
  const harness = await mount({
    admission: rulesSnapshot,
    resolveSource: async () => {
      calls += 1;
      return calls === 1
        ? { status: "budgetExhausted", retryable: true, observations: {}, cursor } as unknown as RulesProfileResolution
        : selected({ addonKey: "one", url: `https://media.example/${calls}.mp4` });
    },
    inspect: async () => phoneMedia(),
  });
  t.after(harness.close);
  const request = () => api(harness.base, "/api/device-source", {
    method: "POST",
    user: "ada",
    body: { type: "movie", videoId: "tt0113277", profile: { profileId: "balanced", revision: 1 } },
  });

  assert.equal((await request()).status, 200);
  assert.equal(harness.resolverCalls[1]?.cursor, cursor, "the budget cursor is passed back to the resolver");

  let unsuitable = 0;
  const tired = await mount({
    admission: rulesSnapshot,
    resolveSource: async () => selected({ addonKey: "one", url: `https://media.example/bad-${++unsuitable}.avi` }),
    inspect: async () => phoneMedia({ container: "avi" }),
  });
  t.after(tired.close);
  const missing = await api(tired.base, "/api/device-source", {
    method: "POST",
    user: "ada",
    body: { type: "movie", videoId: "tt0113277", profile: { profileId: "balanced", revision: 1 } },
  });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { messageKey?: string }).messageKey, "err.noMatchingSource");
  assert.equal(unsuitable, 5);
});

test("POST /api/device-source stops probing after its deadline", async (t) => {
  let stopped = false;
  const harness = await mount({
    admission: rulesSnapshot,
    sourceDeadlineMs: 25,
    resolveSource: (input) => new Promise((_resolve, reject) => {
      input.signal.addEventListener("abort", () => {
        stopped = true;
        reject(input.signal.reason);
      }, { once: true });
    }),
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/device-source", {
    method: "POST",
    user: "ada",
    body: { type: "movie", videoId: "tt0113277", profile: { profileId: "balanced", revision: 1 } },
  });
  assert.equal(response.status, 404);
  assert.equal(stopped, true);
});

test("a phone goes on with a film where it stopped after the server was started again", async (t) => {
  const { at, url: source } = await sourceServer(t);
  at.film = Buffer.from("0123456789".repeat(100));
  at.headers = { etag: '"one"' };
  const dataDir = await mkdtemp(path.join(tmpdir(), "device-restart-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const before = await mount({ source: { url: source, addonKey: "addon" } });
  const { url } = await (await api(before.base, "/api/device-download", { method: "POST", user: "ada", body: { title: "Film" } })).json() as { url: string };
  const first = await fetch(`${before.base}${url}`, { headers: { "x-user": "ada" } });
  await first.text();
  await saveDeviceTickets(dataDir, before.tickets, Date.now());
  await before.close();

  const tickets: Harness["tickets"] = new Map();
  await takeDeviceTickets(dataDir, tickets, Date.now(), () => true);
  const after = await mount({ source: { url: source, addonKey: "addon" }, tickets });
  t.after(after.close);
  const rest = await fetch(`${after.base}${url}`, { headers: { "x-user": "ada", range: "bytes=400-", "if-range": first.headers.get("etag")! } });
  assert.equal(rest.status, 206);
  assert.equal(await rest.text(), "0123456789".repeat(60));
  assert.equal((await api(after.base, url, { user: "bob" })).status, 404, "the link still belongs to one sign-in");
});
