import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import express from "express";
import type { AirPlayAccess } from "../airplay-access.js";
import type { SessionInfo } from "../auth.js";
import { configureClientAddresses, installedClientAddressConfig } from "../client-address.js";
import { messageKeyOf } from "../errors.js";
import { flushLog, initLogger, readLog, setLevel } from "../logger.js";
import { answerMediaFailure } from "../media-failure.js";
import { mediaResources as registry, MediaResources, ResourceError, type ResourceOwner } from "../media-resources.js";
import type { MediaServerManager } from "../media-server-manager.js";
import { MediaServerPlaybackGuard } from "../media-server-playback.js";
import { sealRemoteContent } from "../media-server-reference.js";
import { MediaServerSources } from "../media-server-sources.js";
import { MediaServerError } from "../media-server-types.js";
import type { PlaybackManager, PlaybackOptions } from "../playback.js";
import { RangeCache } from "../range-cache.js";
import { sourcePace } from "../conversion-pace.js";
import { mp4Patches, mp4SourceKey } from "../mp4-layout.js";
import { RemoteReadAhead, type OpenRange } from "../remote-read-ahead.js";
import { SHARED_READ_LIMITS, SharedRemoteReads } from "../shared-remote-read.js";
import { isUserAllowed } from "../roles.js";
import type { StatsLog } from "../stats.js";
import { defaultInstanceSettings, defaultPrefs, type Store } from "../store.js";
import type { StreamItem } from "../types.js";
import type { UserRecord } from "../users.js";
import { SyncBusy, SyncSuperseded, type SubtitleSyncRunner, type SyncRequest } from "../subtitle-sync-runner.js";
import { UnderstoodSoundStore } from "../understood-sound.js";
import { registerPlaybackRoutes, servedMediaType, type PlaybackDeps } from "./playback.js";

const ID = "pb_000001";
const TOKEN = "airplay-token";
const ADA: ResourceOwner = { userId: "usr_00000001", sid: "sid-ada", expiresAt: Date.now() + 3_600_000 };
const BOB: ResourceOwner = { userId: "usr_00000002", sid: "sid-bob", expiresAt: Date.now() + 3_600_000 };
// The guard is fail-closed, so the fake session owns a real media resource in the registry.
const RESOURCE = registry.mediaStream({ url: "https://example.test/video.mp4" } as StreamItem, ADA).resourceId;
const sealedRemote = (subtitleIndex?: number): string => sealRemoteContent({
  provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
  connectionId: `mconn_${"a".repeat(32)}`, libraryId: `rlib_${"b".repeat(32)}`, generation: 2, mediaSourceId: "v1",
  ...(subtitleIndex === undefined ? {} : { subtitleIndex }),
  owner: { userId: ADA.userId, sid: ADA.sid, expiresAt: ADA.expiresAt, secretStamp: "c".repeat(64) },
});

interface Harness {
  base: string;
  attended: string[];
  errors: unknown[];
  stopped: string[];
  stopReasons: string[];
  pings: Array<{ id: string; paused: boolean | undefined }>;
  fetched: Array<{ id: string; generation: string; file: string }>;
  waitingFor: Array<{ id: string; absolute: number }>;
  sidecarSeeks: Array<{ id: string; position: number; seekId: number }>;
  mediaSources: MediaServerSources;
  playbackOwners: Map<string, { owner: ResourceOwner; resourceId: string; sourceId?: string; soundKey?: string }>;
  /** The manager the routes call; a test can replace one method to hold a preparation open. */
  playback: Record<string, any>;
  useSource(stream: StreamItem): void;
  seedRemote(): string;
  waitForMediaClose(resourceId: string): Promise<void>;
  close(): Promise<void>;
}

/** The routes take every collaborator from the deps, so the app here is a real express
 *  instance over a playback manager that records what it was asked to do. */
const mount = async (remoteReadAhead = new RemoteReadAhead(), over: Partial<PlaybackDeps> = {}): Promise<Harness> => {
  const attended: string[] = [];
  const errors: unknown[] = [];
  const stopped: string[] = [];
  const stopReasons: string[] = [];
  const pings: Array<{ id: string; paused: boolean | undefined }> = [];
  const fetched: Array<{ id: string; generation: string; file: string }> = [];
  const waitingFor: Array<{ id: string; absolute: number }> = [];
  const sidecarSeeks: Array<{ id: string; position: number; seekId: number }> = [];
  let source = { url: "https://example.test/video.mp4" } as StreamItem;
  const sessions = { ada: ADA, bob: BOB };
  const userOf = (req: express.Request) => (req.header("x-user") === "bob" ? "bob" : "ada");
  const ownerOf = (req: express.Request) => sessions[userOf(req)];
  const playbackOwners = new Map<string, { owner: ResourceOwner; resourceId: string; sourceId?: string; soundKey?: string }>([[ID, { owner: ADA, resourceId: RESOURCE }]]);
  const mediaCloses = new Map<string, { seen: number; waiters: Array<() => void> }>();
  const resources = new MediaResources();
  const mediaSources = new MediaServerSources(
    { users: () => [], mediaConnections: () => [], remoteLibraries: () => [] } as unknown as Store,
    {} as unknown as MediaServerManager,
    resources,
  );
  const mediaServerGuard = new MediaServerPlaybackGuard({
    sources: mediaSources, resources, playbackOwners, activeMedia: new Set(),
    revocations: { stopResource: async () => undefined },
  }, { intervalMs: 30_000, timeoutMs: 5_000 });

  const playback: Record<string, any> = {
    attended: (id: string) => { attended.push(id); },
    stop: async (id: string, reason = "closed") => { stopped.push(id); stopReasons.push(reason); },
    ping: (id: string, paused: boolean | undefined) => { pings.push({ id, paused }); },
    fetched: (id: string, generation: string, file: string) => { fetched.push({ id, generation, file }); },
    waitingFor: (id: string, absolute: number) => { waitingFor.push({ id, absolute }); },
    repositionSidecar: async (id: string, position: number, seekId: number) => {
      sidecarSeeks.push({ id, position, seekId });
      return { sidecarUrl: `/api/playback/${id}/sidecar.vtt?revision=r${seekId}&offset=0.000`, seekId };
    },
    directory: () => "/tmp/session-generation",
    wholeFile: async () => undefined,
    pqPicture: () => false,
    preview: async () => undefined,
    sidecar: async () => undefined,
    status: () => ({ generation: 1, conversion: "short", reached: 60 }),
    seek: async () => ({ id: ID, url: "u" }),
    escalate: async () => ({ id: ID, url: "u" }),
    track: async () => ({ id: ID, url: "u" }),
    inspectPatiently: async () => ({}),
    start: async () => ({ id: "pb_started", url: "/api/playback/pb_started/0/master.m3u8" }),
    syncSource: () => ({
      url: "http://127.0.0.1:8080/api/media/sync",
      library: true,
      libraryKey: "lib_00000001/movies/film.mkv",
      duration: 3600,
      audioTracks: [{ index: 0, codec: "aac" }],
    }),
  };

  const deps: PlaybackDeps = {
    store: {
      addons: () => [],
      libraries: () => [],
      settings: () => ({ ...defaultInstanceSettings() }),
    } as unknown as Store,
    needsSetup: () => false,
    currentSession: (req) => ({
      sid: sessions[userOf(req)].sid,
      userId: "usr_00000001",
      expiresAt: sessions[userOf(req)].expiresAt,
      maxExpiresAt: sessions[userOf(req)].expiresAt,
    }) as SessionInfo,
    currentUser: (req) => ({ username: userOf(req) }) as unknown as UserRecord,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    airplayAccess: { create: () => undefined, television: () => undefined, remove: () => undefined, url: (_id: string, url: string) => url } as unknown as AirPlayAccess,
    airplayRequest: (req) => {
      if (req.query.airplay !== TOKEN) return undefined;
      return { playbackId: ID, owner: ADA, resourceId: RESOURCE, token: TOKEN, expiresAt: Date.now() + 60_000 };
    },
    answerHeaders: () => ({}),
    countBytes: () => undefined,
    httpSourceOf: async () => source,
    internalMediaRequest: () => false,
    libraryTarget: async (value: string) => value,
    noteSourceQuiet: () => undefined,
    ownerOf,
    playback: playback as unknown as PlaybackManager,
    mediaSources,
    mediaServerGuard,
    playbackMeta: () => ({ source: "catalog", provider: "example.test", title: "title", kind: "other" }),
    playbackOwners,
    playbackResponse: (value) => value,
    prefsOf: () => defaultPrefs(),
    quietSources: new Map(),
    rangeCache: new RangeCache(),
    remoteReadAhead,
    sharedReads: new SharedRemoteReads(),
    safeInspection: () => ({ duration: undefined, video: undefined, audioTracks: [], subtitleTracks: [] }),
    sleep: async () => undefined,
    sourceIsQuiet: () => false,
    stats: { complete: () => undefined, activity: { record: () => undefined } } as unknown as StatsLog,
    subtitleDelay: () => 0,
    subtitleSync: { run: async () => ({ outcome: "unsure" }) } as unknown as SubtitleSyncRunner,
    understoodSounds: new UnderstoodSoundStore(),
    trackMedia: (_owner, res, resourceId) => {
      if (!resourceId) return;
      res.once("close", () => {
        const state = mediaCloses.get(resourceId);
        const waiter = state?.waiters.shift();
        if (waiter) waiter();
        else mediaCloses.set(resourceId, { seen: (state?.seen ?? 0) + 1, waiters: state?.waiters ?? [] });
      });
    },
    SOURCE_ATTEMPTS: 3,
    SOURCE_RETRY_MS: 400,
    SOURCE_RESUMES: 5,
    SOURCE_HEADER_MS: 30_000,
    SOURCE_SILENT_MS: 15_000,
    SOURCE_QUIET_HEADER_MS: 6_000,
    ...over,
  };

  const app = express();
  app.use(express.json());
  registerPlaybackRoutes(app, deps);
  app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    errors.push(error);
    if (answerMediaFailure(error, req, res)) return;
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    attended,
    errors,
    stopped,
    stopReasons,
    pings,
    fetched,
    waitingFor,
    sidecarSeeks,
    mediaSources,
    playbackOwners,
    playback,
    useSource: (stream: StreamItem) => { source = stream; },
    seedRemote: () => registry.mediaStream({ url: sealedRemote() } as StreamItem, ADA).resourceId,
    waitForMediaClose: (resourceId: string) => {
      const state = mediaCloses.get(resourceId);
      if (state?.seen) {
        state.seen -= 1;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const next = state ?? { seen: 0, waiters: [] };
        next.waiters.push(resolve);
        mediaCloses.set(resourceId, next);
      });
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const api = (base: string, pathname: string, init: { method?: string; body?: unknown; user?: "ada" | "bob"; headers?: Record<string, string> } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.user ? { "x-user": init.user } : {}),
      ...(init.headers ?? {}),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

/** `fetch` resolves a dot segment before it leaves, so a path the handler must judge goes on
 *  the wire as it stands. */
const rawGet = (base: string, pathname: string, user: "ada" | "bob") =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const url = new URL(base);
    const request = http.request({ host: url.hostname, port: url.port, path: pathname, method: "GET", headers: { "x-user": user } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject);
    request.end();
  });

const rawGetBody = (base: string, pathname: string, user: "ada" | "bob", acceptEncoding?: string) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const url = new URL(base);
    const request = http.request({
      host: url.hostname, port: url.port, path: pathname, method: "GET",
      headers: { "x-user": user, ...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}) },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on("error", reject);
    request.end();
  });

test("subtitle sync passes the logical audio track, label, file name and request-bound readers to the runner", async (t) => {
  let seen: SyncRequest | undefined;
  const subtitleId = registry.add({ url: "file://lib_00000002/Film.en.forced.srt" }, ADA, "subtitle");
  t.after(() => registry.remove(subtitleId));
  const harness = await mount(undefined, {
    prefsOf: () => ({ ...defaultPrefs(), subtitleAutoSync: true }),
    subtitleSync: {
      run: async (request: SyncRequest) => {
        seen = request;
        return { outcome: "shifted", shift: 1.25, stretch: 1 };
      },
    } as unknown as SubtitleSyncRunner,
  });
  t.after(harness.close);

  const response = await api(harness.base, `/api/playback/${ID}/subtitle-sync`, {
    method: "POST",
    user: "ada",
    body: { subtitleId, lang: "en", audioTrack: 0, label: "English" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { outcome: "shifted", shift: 1.25, stretch: 1 });
  assert.equal(seen?.audioTrack, 0);
  assert.equal(seen?.label, "English");
  assert.equal(seen?.fileName, "Film.en.forced.srt");
  assert.equal(await seen?.resolveLibraryFile(), "lib_00000001/movies/film.mkv");
});

test("subtitle sync refuses another account's session, an unknown subtitle and a bad audio track", async (t) => {
  const subtitleId = registry.add({ url: "file://lib_00000002/Film.srt" }, ADA, "subtitle");
  t.after(() => registry.remove(subtitleId));
  const harness = await mount(undefined, { prefsOf: () => ({ ...defaultPrefs(), subtitleAutoSync: true }) });
  t.after(harness.close);

  const other = await api(harness.base, `/api/playback/${ID}/subtitle-sync`, {
    method: "POST", user: "bob", body: { subtitleId, audioTrack: 0 },
  });
  assert.equal(other.status, 404);
  const unknown = await api(harness.base, `/api/playback/${ID}/subtitle-sync`, {
    method: "POST", user: "ada", body: { subtitleId: "sub_unknown", audioTrack: 0 },
  });
  assert.equal(unknown.status, 404);
  for (const audioTrack of [1, -1, 1.5, "0"]) {
    const bad = await api(harness.base, `/api/playback/${ID}/subtitle-sync`, {
      method: "POST", user: "ada", body: { subtitleId, audioTrack },
    });
    assert.equal(bad.status, 400);
  }
});

const understoodHarness = async (t: TestContext) => {
  const said = new Map<string, Set<number>>();
  const at = (userId: string, key: string) => said.get(`${userId} ${key}`) ?? new Set<number>();
  const harness = await mount(undefined, {
    prefsOf: () => ({ ...defaultPrefs(), audioLanguage: "cs" }),
    understoodSounds: {
      of: async (userId: string, key: string) => at(userId, key),
      say: async (userId: string, key: string, track: number) => {
        said.set(`${userId} ${key}`, new Set([...at(userId, key), track]));
      },
      forget: async (userId: string, key: string, track: number) => {
        said.set(`${userId} ${key}`, new Set([...at(userId, key)].filter((one) => one !== track)));
      },
    } as unknown as UnderstoodSoundStore,
  });
  t.after(harness.close);
  const starts: number[][] = [];
  harness.playback.start = async (_stream: StreamItem, _capabilities: unknown, options: PlaybackOptions) => {
    starts.push([...options.understoodSounds ?? []]);
    return { id: "pb_sound", url: "/api/playback/pb_sound/0/master.m3u8" };
  };
  harness.playback.understand = (_id: string, track: number, understood: boolean) =>
    track === 0 ? [{ index: 0, codec: "aac", ...(understood ? { said: true } : {}) }] : undefined;
  const start = async (user: "ada" | "bob" = "ada") => {
    assert.equal((await api(harness.base, "/api/playback", { method: "POST", user, body: { sourceId: "s" } })).status, 201);
    return starts.at(-1);
  };
  const say = (body: unknown, user: "ada" | "bob" = "ada", id = "pb_sound") =>
    api(harness.base, `/api/playback/${id}/understood`, { method: "POST", user, body });
  return { harness, start, say, said };
};

test("a sound the viewer said they understand is known at the next start of the same source, and only there", async (t) => {
  const { harness, start, say } = await understoodHarness(t);
  harness.useSource({ url: "https://example.test/a.mkv", addonKey: "addon" } as StreamItem);
  assert.deepEqual(await start(), []);
  const response = await say({ audioTrack: 0, understood: true });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { understood: true });
  assert.deepEqual(await start(), [0]);
  assert.deepEqual(await start("bob"), [], "another account did not say so");
  harness.useSource({ url: "https://example.test/b.mkv", addonKey: "addon" } as StreamItem);
  assert.deepEqual(await start(), [], "another source may speak differently");
});

test("a sound the viewer said they understand can be taken back", async (t) => {
  const { start, say } = await understoodHarness(t);
  await start();
  await say({ audioTrack: 0, understood: true });
  const response = await say({ audioTrack: 0, understood: false });
  assert.deepEqual(await response.json(), { understood: false });
  assert.deepEqual(await start(), []);
});

test("saying a sound is understood refuses another account's session and a bad request, and remembers nothing", async (t) => {
  const { start, say, said } = await understoodHarness(t);
  await start();
  assert.equal((await say({ audioTrack: 0, understood: true }, "bob")).status, 404);
  assert.equal((await say({ audioTrack: 0, understood: true }, "ada", ID)).status, 400, "a session without a known source");
  for (const body of [
    { audioTrack: 1, understood: true }, { audioTrack: -1, understood: true }, { audioTrack: 0.5, understood: true },
    { audioTrack: "0", understood: true }, { understood: true }, { audioTrack: 0 }, { audioTrack: 0, understood: "yes" },
  ]) assert.equal((await say(body)).status, 400, JSON.stringify(body));
  assert.equal(said.size, 0);
});

test("subtitle sync answers unsupported when the setting is off or the subtitle belongs to a media server", async (t) => {
  let enabled = false;
  const local = registry.add({ url: "file://lib_00000002/Film.srt" }, ADA, "subtitle");
  const remote = registry.add({ url: sealedRemote(0) }, ADA, "subtitle");
  t.after(() => { registry.remove(local); registry.remove(remote); });
  let calls = 0;
  const harness = await mount(undefined, {
    prefsOf: () => ({ ...defaultPrefs(), subtitleAutoSync: enabled }),
    subtitleSync: { run: async () => { calls += 1; return { outcome: "inStep" }; } } as unknown as SubtitleSyncRunner,
  });
  t.after(harness.close);

  const off = await api(harness.base, `/api/playback/${ID}/subtitle-sync`, {
    method: "POST", user: "ada", body: { subtitleId: local, audioTrack: 0 },
  });
  assert.deepEqual(await off.json(), { outcome: "unsupported" });
  enabled = true;
  const mediaServer = await api(harness.base, `/api/playback/${ID}/subtitle-sync`, {
    method: "POST", user: "ada", body: { subtitleId: remote, audioTrack: 0 },
  });
  assert.deepEqual(await mediaServer.json(), { outcome: "unsupported" });
  assert.equal(calls, 0);
});

for (const revoked of ["playing", "subtitle"] as const) {
  test(`a revoked ${revoked} library grant during measurement refuses the sync`, async (t) => {
    const playingId = registry.add({ url: "file://lib_00000001/movies/film.mkv" }, ADA, "media");
    const subtitleId = registry.add({ url: "file://lib_00000002/Film.srt" }, ADA, "subtitle");
    t.after(() => { registry.remove(playingId); registry.remove(subtitleId); });
    const harness = await mount(undefined, {
      prefsOf: () => ({ ...defaultPrefs(), subtitleAutoSync: true }),
      requireAccess: (_req, need) => {
        const revokedLibrary = revoked === "playing" ? "lib_00000001" : "lib_00000002";
        if (need?.libraryId === revokedLibrary) throw Object.assign(new Error("revoked"), { status: 404 });
      },
      subtitleSync: {
        run: async (request: SyncRequest) => {
          request.recheck();
          return { outcome: "inStep" };
        },
      } as unknown as SubtitleSyncRunner,
    });
    t.after(harness.close);
    harness.playbackOwners.set(ID, { owner: ADA, resourceId: playingId });

    const response = await api(harness.base, `/api/playback/${ID}/subtitle-sync`, {
      method: "POST", user: "ada", body: { subtitleId, audioTrack: 0 },
    });
    assert.equal(response.status, 404);
  });
}

test("subtitle sync maps busy and superseded runner errors to the translated 409 responses", async (t) => {
  const subtitleId = registry.add({ url: "file://lib_00000002/Film.srt" }, ADA, "subtitle");
  t.after(() => registry.remove(subtitleId));
  let failure: Error = new SyncBusy();
  const harness = await mount(undefined, {
    prefsOf: () => ({ ...defaultPrefs(), subtitleAutoSync: true }),
    subtitleSync: { run: async () => { throw failure; } } as unknown as SubtitleSyncRunner,
  });
  t.after(harness.close);

  for (const [error, messageKey, code] of [
    [new SyncBusy(), "err.subtitleSyncBusy", "SUBTITLE_SYNC_BUSY"],
    [new SyncSuperseded(), "err.subtitleSyncSuperseded", "SUBTITLE_SYNC_SUPERSEDED"],
  ] as const) {
    failure = error;
    const response = await api(harness.base, `/api/playback/${ID}/subtitle-sync`, {
      method: "POST", user: "ada", body: { subtitleId, audioTrack: 0 },
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: error.message, messageKey, code });
  }
});

test("a native player that asks for it gets an address that needs no cookie, and no other player does", async (t) => {
  const granted: string[] = [];
  const access = {
    create: (id: string) => { granted.push(id); },
    remove: () => undefined,
    url: (id: string, url: string) => (granted.includes(id) ? `${url}?airplay=${TOKEN}` : url),
  } as unknown as AirPlayAccess;
  const harness = await mount(undefined, { airplayAccess: access, playbackResponse: (value) => ({ ...value, url: access.url(value.id, value.url) }) });
  t.after(harness.close);
  const start = async (capabilities: Record<string, unknown>) => {
    const response = await api(harness.base, "/api/playback", { method: "POST", user: "ada", body: { capabilities } });
    assert.equal(response.status, 201);
    return (await response.json() as { url: string }).url;
  };
  assert.equal(await start({ containers: ["mkv"] }), "/api/playback/pb_started/0/master.m3u8");
  assert.equal(await start({ containers: ["mkv"], airplay: true }), `/api/playback/pb_started/0/master.m3u8?airplay=${TOKEN}`);
});

test("POST /api/playback validates and normalizes the offered addon subtitle languages", async (t) => {
  const received: Array<Record<string, unknown>> = [];
  const harness = await mount(undefined, {
    prefsOf: () => ({ ...defaultPrefs(), subtitleLanguage: "cs", secondSubtitleLanguage: "de" }),
  });
  t.after(harness.close);
  harness.playback.start = async (_stream: StreamItem, _caps: unknown, options: Record<string, unknown>) => {
    received.push(options);
    return { id: "pb_options", mode: "direct", url: "/api/playback/pb_options/0/master.m3u8", offset: 0 };
  };

  const response = await api(harness.base, "/api/playback", {
    method: "POST",
    user: "ada",
    body: { addonSubtitleLanguages: ["cze", "xx-yy", "klingon", "cs"] },
  });
  assert.equal(response.status, 201);
  assert.equal(received.length, 1);
  assert.equal(received[0]!.secondSubtitleLanguage, "de");
  assert.deepEqual(received[0]!.addonSubtitleLanguages, ["cs", "xx"]);

  for (const addonSubtitleLanguages of ["cs", [1], Array.from({ length: 101 }, () => "cs")]) {
    const refused = await api(harness.base, "/api/playback", {
      method: "POST",
      user: "ada",
      body: { addonSubtitleLanguages },
    });
    assert.equal(refused.status, 400);
  }
  assert.equal(received.length, 1);
});

test("POST /api/playback forwards an embedded subtitle's forced state only when it is a boolean beside a language", async (t) => {
  const received: Array<Record<string, unknown>> = [];
  const harness = await mount(undefined);
  t.after(harness.close);
  harness.playback.start = async (_stream: StreamItem, _caps: unknown, options: Record<string, unknown>) => {
    received.push(options);
    return { id: "pb_options", mode: "direct", url: "/api/playback/pb_options/0/master.m3u8", offset: 0 };
  };

  for (const body of [
    { subtitleLanguage: "cs", subtitleForced: false },
    { subtitleLanguage: "cs", subtitleForced: true },
    { subtitleLanguage: "cs", subtitleForced: "false" },
    { subtitleForced: true },
  ]) {
    const response = await api(harness.base, "/api/playback", { method: "POST", user: "ada", body });
    assert.equal(response.status, 201);
  }
  assert.equal(received[0]!.subtitleForced, false);
  assert.equal(received[1]!.subtitleForced, true);
  assert.equal(Object.hasOwn(received[2]!, "subtitleForced"), false);
  assert.equal(Object.hasOwn(received[3]!, "subtitleForced"), false);
});

test("POST /api/playback reads the original track only for an account that wants it styled", async (t) => {
  const received: Array<Record<string, unknown>> = [];
  let prefs = defaultPrefs();
  const harness = await mount(undefined, { prefsOf: () => prefs });
  t.after(harness.close);
  harness.playback.start = async (_stream: StreamItem, capabilities: Record<string, unknown>) => {
    received.push(capabilities);
    return { id: "pb_styled", mode: "direct", url: "/api/playback/pb_styled/0/master.m3u8", offset: 0 };
  };
  const start = () => api(harness.base, "/api/playback", { method: "POST", user: "ada", body: { capabilities: { h264: true, styledSubtitles: true } } });

  assert.equal((await start()).status, 201);
  prefs = { ...prefs, styledSubtitles: true };
  assert.equal((await start()).status, 201);
  assert.deepEqual(received, [{ h264: true }, { h264: true, styledSubtitles: true }]);
});

test("POST /api/playback passes the account's second audio language", async (t) => {
  const received: Array<Record<string, unknown>> = [];
  const harness = await mount(undefined, {
    prefsOf: () => ({ ...defaultPrefs(), secondAudioLanguage: "fr" }),
  });
  t.after(harness.close);
  harness.playback.start = async (_stream: StreamItem, _caps: unknown, options: Record<string, unknown>) => {
    received.push(options);
    return { id: "pb_options", mode: "direct", url: "/api/playback/pb_options/0/master.m3u8", offset: 0 };
  };

  const response = await api(harness.base, "/api/playback", {
    method: "POST",
    user: "ada",
    body: {},
  });
  assert.equal(response.status, 201);
  assert.equal(received[0]!.secondAudioLanguage, "fr");
});

test("POST /api/playback passes the session's account to the conversion limiter", async (t) => {
  let accountUserId: string | undefined;
  const harness = await mount();
  t.after(harness.close);
  harness.playback.start = async (
    _stream: StreamItem,
    _caps: unknown,
    _options: unknown,
    _signal?: AbortSignal,
    account?: string,
  ) => {
    accountUserId = account;
    return { id: "pb_account", mode: "direct", url: "/api/playback/pb_account/0/master.m3u8", offset: 0 };
  };

  const response = await api(harness.base, "/api/playback", { method: "POST", user: "ada", body: {} });
  assert.equal(response.status, 201);
  assert.equal(accountUserId, "usr_00000001");
});

test("POST /api/playback applies the away limit and takes a fresh verdict on every start", async (t) => {
  const previous = installedClientAddressConfig();
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(previous));
  let prefs = defaultPrefs();
  const settings = { ...defaultInstanceSettings(), remoteQualityDefault: 720 as const };
  const received: Array<Record<string, unknown>> = [];
  const harness = await mount(undefined, {
    store: { addons: () => [], libraries: () => [], settings: () => settings } as unknown as Store,
    prefsOf: () => prefs,
  });
  t.after(harness.close);
  harness.playback.start = async (_stream: StreamItem, _caps: unknown, options: Record<string, unknown>) => {
    received.push(options);
    return { id: `pb_${received.length}`, url: "/api/playback/pb/0/master.m3u8" };
  };
  const start = (address?: string) => api(harness.base, "/api/playback", {
    method: "POST",
    user: "ada",
    body: {},
    headers: address === undefined ? {} : { "x-forwarded-for": address },
  });

  assert.equal((await start("203.0.113.20")).status, 201);
  assert.deepEqual(
    { away: received[0]!.away, limit: received[0]!.limit },
    { away: true, limit: 720 },
  );
  assert.equal(JSON.stringify(received[0]).includes("203.0.113.20"), false, "the address never reaches playback options");

  assert.equal((await start("192.168.1.20")).status, 201);
  assert.deepEqual(
    { away: received[1]!.away, limit: received[1]!.limit },
    { away: false, limit: undefined },
  );

  prefs = { ...defaultPrefs(), remoteQuality: "none" };
  assert.equal((await start("203.0.113.20")).status, 201);
  assert.equal(received[2]!.limit, undefined);

  prefs = { ...defaultPrefs(), remoteQuality: 480 };
  assert.equal((await start("203.0.113.20")).status, 201);
  assert.equal(received[3]!.limit, 480);

  prefs = { ...defaultPrefs(), remoteQuality: 1080 };
  assert.equal((await start("203.0.113.20")).status, 201);
  assert.equal(received[4]!.limit, 1080, "an adult's choice may exceed the server default");

  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  settings.homeNetworks = ["203.0.113.0/24"];
  prefs = defaultPrefs();
  assert.equal((await start("203.0.113.20")).status, 201);
  assert.equal(received[5]!.away, false, "an added home range follows the shared classifier");
});

test("POST /api/playback counts an unresolved client address as away", async (t) => {
  const previous = installedClientAddressConfig();
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  t.after(() => configureClientAddresses(previous));
  const received: Array<Record<string, unknown>> = [];
  const harness = await mount(undefined, {
    store: {
      addons: () => [],
      libraries: () => [],
      settings: () => ({ ...defaultInstanceSettings(), remoteQualityDefault: 720 as const }),
    } as unknown as Store,
  });
  t.after(harness.close);
  harness.playback.start = async (_stream: StreamItem, _caps: unknown, options: Record<string, unknown>) => {
    received.push(options);
    return { id: "pb_unresolved", url: "/api/playback/pb_unresolved/0/master.m3u8" };
  };

  const response = await api(harness.base, "/api/playback", {
    method: "POST",
    user: "ada",
    body: {},
    headers: { "x-forwarded-for": "not-an-address" },
  });
  assert.equal(response.status, 201);
  assert.equal(received[0]!.away, true);
  assert.equal(received[0]!.limit, 720);
});

test("both playback preparation routes map a bitrate refusal for both authorization checks", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.useSource({ url: sealedRemote() } as StreamItem);
  const sources = harness.mediaSources as unknown as { assertCurrent(): void; authorize(): Promise<void> };
  sources.assertCurrent = () => undefined;

  for (const path of ["/api/inspect", "/api/playback"]) {
    for (const failAt of [1, 2]) {
      let calls = 0;
      sources.authorize = async () => {
        calls += 1;
        if (calls === failAt) throw new MediaServerError("bitrate-limit", "x");
      };
      const response = await api(harness.base, path, { method: "POST", user: "ada", body: {} });
      assert.equal(response.status, 403, `${path} authorization ${failAt}`);
      assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.mediaServerBitrateLimit");
      assert.equal(calls, failAt, `${path} reached authorization ${failAt}`);
    }
  }
});

test("playback preparation maps policy refusals without forwarding provider text", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.useSource({ url: sealedRemote() } as StreamItem);
  const sources = harness.mediaSources as unknown as { assertCurrent(): void; authorize(): Promise<void> };
  sources.assertCurrent = () => undefined;

  const sentinel = "SENTINEL-PROVIDER-TEXT";
  for (const path of ["/api/inspect", "/api/playback"]) {
    for (const [error, status, key] of [
      [new MediaServerError("playback-not-allowed", sentinel), 403, "err.mediaServerPlaybackNotAllowed"],
      [new MediaServerError("no-compatible-stream", sentinel), 422, "err.mediaServerNoCompatibleStream"],
    ] as const) {
      sources.authorize = async () => { throw error; };
      const response = await api(harness.base, path, { method: "POST", user: "ada", body: {} });
      assert.equal(response.status, status, `${path} ${error.code}`);
      const body = await response.text();
      assert.equal((JSON.parse(body) as { messageKey?: string }).messageKey, key);
      assert.equal(body.includes(sentinel), false, "provider text never reaches the response");
    }
  }
});

test("the ownership guard answers somebody else's session with a bare 404", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, `/api/playback/${ID}/ping`, { method: "POST", user: "bob" });

  assert.equal(response.status, 404, "404, so the answer does not confirm the session exists");
  assert.deepEqual(await response.json(), { error: "The playback session no longer exists.", messageKey: "err.playbackSessionGone", code: "RESOURCE_NOT_FOUND" });
  assert.deepEqual(harness.attended, [], "a refused request never keeps the session alive");
});

test("the owner reads a playback status and another account cannot", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const owner = await api(harness.base, `/api/playback/${ID}/status`, { user: "ada" });
  assert.equal(owner.status, 200);
  assert.deepEqual(await owner.json(), { generation: 1, conversion: "short", reached: 60 });
  assert.equal(isUserAllowed("GET", `/playback/${ID}/status`), true);

  const other = await api(harness.base, `/api/playback/${ID}/status`, { user: "bob" });
  assert.equal(other.status, 404);
});

test("the ping hands a finite waiting position to the playback manager", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, `/api/playback/${ID}/ping`, { method: "POST", user: "ada", body: { waitingFor: 123.5 } });
  assert.equal(response.status, 204);
  assert.deepEqual(harness.waitingFor, [{ id: ID, absolute: 123.5 }]);
});

test("a track request passes a valid audio channel cap and clears it with null", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const received: Array<Record<string, unknown>> = [];
  harness.playback.track = async (_id: string, changes: Record<string, unknown>) => {
    received.push(changes);
    return { id: ID, url: "u", audioTrack: 0, subtitleTrack: null, quality: null, audioTracks: [], subtitleTracks: [], mode: "remux", offset: 0, hardware: false, acceleration: false };
  };

  for (const maxAudioChannels of [6, null, 0, 9, 1.5, "6"]) {
    const response = await api(harness.base, `/api/playback/${ID}/track`, {
      method: "POST",
      user: "ada",
      body: { time: 30, maxAudioChannels },
    });
    assert.equal(response.status, 200);
  }

  assert.deepEqual(received.map((changes) => changes.maxAudioChannels), [6, null, undefined, undefined, undefined, undefined]);
  assert.deepEqual(received.map((changes) => "maxAudioChannels" in changes), [true, true, false, false, false, false]);
});

test("POST /track passes a cap-only note on only when it says so", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const received: Array<Record<string, unknown>> = [];
  harness.playback.track = async (_id: string, changes: Record<string, unknown>) => {
    received.push(changes);
    return { id: ID, url: "u", audioTrack: 0, subtitleTrack: null, quality: null, audioTracks: [], subtitleTracks: [], mode: "remux", offset: 0, hardware: false, acceleration: false };
  };

  for (const note of [true, "true", 1, undefined]) {
    const response = await api(harness.base, `/api/playback/${ID}/track`, { method: "POST", user: "ada", body: { time: 30, maxAudioChannels: 6, note } });
    assert.equal(response.status, 200);
  }

  assert.deepEqual(received.map((changes) => changes.note), [true, undefined, undefined, undefined]);
});

test("a sidecar seek is serialized through the playback manager and guarded like the session", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const owner = await api(harness.base, `/api/playback/${ID}/sidecar/seek`, {
    method: "POST",
    user: "ada",
    body: { position: 920.5, seekId: 12 },
  });
  assert.equal(owner.status, 200);
  assert.deepEqual(await owner.json(), {
    sidecarUrl: `/api/playback/${ID}/sidecar.vtt?revision=r12&offset=0.000`,
    seekId: 12,
  });
  assert.deepEqual(harness.sidecarSeeks, [{ id: ID, position: 920.5, seekId: 12 }]);

  const other = await api(harness.base, `/api/playback/${ID}/sidecar/seek`, {
    method: "POST",
    user: "bob",
    body: { position: 30, seekId: 13 },
  });
  assert.equal(other.status, 404);
  assert.equal(harness.sidecarSeeks.length, 1);
});

test("a retired sidecar revision answers 410 with the current URL", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.playback.sidecar = async () => ({
    retired: true,
    sidecarUrl: `/api/playback/${ID}/sidecar.vtt?revision=current&offset=0.000`,
  });

  const response = await api(harness.base, `/api/playback/${ID}/sidecar.vtt?revision=old&offset=0&position=10`, { user: "ada" });

  assert.equal(response.status, 410);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), {
    sidecarUrl: `/api/playback/${ID}/sidecar.vtt?revision=current&offset=0.000`,
  });
});

test("the original of a track is served under the rules of the plain one", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const asked: unknown[][] = [];
  harness.playback.sidecar = async (...args: unknown[]) => { asked.push(args); return { state: "ready", text: "[Script Info]\n", complete: false, coverage: 42.4 }; };

  const response = await api(harness.base, `/api/playback/${ID}/sidecar.ass?revision=r1&offset=10&position=20`, { user: "ada" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/x-ssa; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-sidecar-coverage"), "42");
  assert.equal(await response.text(), "[Script Info]\n");
  await api(harness.base, `/api/playback/${ID}/sidecar.vtt?revision=r1&offset=10&position=20`, { user: "ada" });
  assert.deepEqual(asked, [[ID, "r1", 10, 0, 20, true], [ID, "r1", 10, 0, 20, false]]);
  assert.equal((await api(harness.base, `/api/playback/${ID}/sidecar.ass`, { user: "bob" })).status, 404);
});

test("a session's font goes to its owner only, and never by a name", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "playback-font-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = path.join(folder, "0.font");
  await writeFile(file, "OTTO font");
  const harness = await mount();
  t.after(harness.close);
  const asked: unknown[] = [];
  harness.playback.subtitleFont = async (_id: string, index: number) => { asked.push(index); return index === 0 ? { file, size: 9 } : undefined; };

  const response = await api(harness.base, `/api/playback/${ID}/font/0`, { user: "ada" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "font/sfnt");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(await response.text(), "OTTO font");
  assert.equal((await api(harness.base, `/api/playback/${ID}/font/7`, { user: "ada" })).status, 404);
  assert.equal((await api(harness.base, `/api/playback/${ID}/font/..%2f0`, { user: "ada" })).status, 404);
  assert.equal((await api(harness.base, `/api/playback/${ID}/font/0`, { user: "bob" })).status, 404);
  assert.deepEqual(asked, [0, 7]);
});

test("the ping keeps everything the playing session listed alive, not only the source it plays", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const kept = t.mock.method(registry, "keepListed");
  harness.playbackOwners.set(ID, { owner: ADA, resourceId: RESOURCE, sourceId: "listed-source" });

  const response = await api(harness.base, `/api/playback/${ID}/ping`, { method: "POST", user: "ada" });
  assert.equal(response.status, 204);
  assert.deepEqual(kept.mock.calls.map((call) => call.arguments), [[ADA.sid]]);
});

test("the ping ignores waiting positions that are not finite non-negative numbers", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  for (const waitingFor of ["123", -1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
    const response = await api(harness.base, `/api/playback/${ID}/ping`, { method: "POST", user: "ada", body: { waitingFor } });
    assert.equal(response.status, 204);
  }
  assert.deepEqual(harness.waitingFor, []);
});

test("the guard lets the owner through, makes the frame uncacheable and marks the session attended", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, `/api/playback/${ID}/ping`, { method: "POST", user: "ada" });

  assert.equal(response.status, 204);
  assert.equal(response.headers.get("cache-control"), "private, no-store", "one viewer's frames are never cached for another");
  assert.deepEqual(harness.attended, [ID], "attended() is what stops a live session being reaped");
});

test("a paused ping body reaches PlaybackManager.ping", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, `/api/playback/${ID}/ping`, { method: "POST", user: "ada", body: { paused: true } });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.pings, [{ id: ID, paused: true }]);
});

test("an empty ping body reaches ping without a paused flag", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, `/api/playback/${ID}/ping`, { method: "POST", user: "ada", body: {} });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.pings, [{ id: ID, paused: undefined }]);
});

test("an AirPlay grant for the session passes the guard where another person's plain session does not", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const granted = await api(harness.base, `/api/playback/${ID}/ping?airplay=${TOKEN}`, { method: "POST", user: "bob" });
  assert.equal(granted.status, 204);
  assert.equal(granted.headers.get("cache-control"), "private, no-store");

  const plain = await api(harness.base, `/api/playback/${ID}/ping`, { method: "POST", user: "bob" });
  assert.equal(plain.status, 404);
});

test("DELETE /api/playback/:id stops the session and logs who closed it", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-playback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previousStdout = process.env.LOG_STDOUT;
  process.env.LOG_STDOUT = "0";
  t.after(() => { if (previousStdout === undefined) delete process.env.LOG_STDOUT; else process.env.LOG_STDOUT = previousStdout; });
  await initLogger(dir);
  setLevel("INFO");
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, `/api/playback/${ID}`, { method: "DELETE", user: "ada" });

  assert.equal(response.status, 204);
  assert.deepEqual(harness.stopped, [ID]);
  assert.deepEqual(harness.stopReasons, ["closed"]);
  await flushLog();
  const written = await readLog({ level: "INFO" });
  assert.match(written, /Playback session closed by the player/);
  assert.match(written, /"user":"ada"/);
});

test("GET /api/playback/:id/:generation/:file refuses a filename with a slash or a dot segment", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const dotSegment = await rawGet(harness.base, `/api/playback/${ID}/gen/%2E%2E`, "ada");
  assert.equal(dotSegment.status, 400);
  assert.equal(dotSegment.body, "");

  const slash = await rawGet(harness.base, `/api/playback/${ID}/gen/a%2Fb.m3u8`, "ada");
  assert.equal(slash.status, 400);
});

test("a segment request reaches the playback ledger", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "routes-playback-segment-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "seg-0-000002.m4s"), "segment");
  const harness = await mount();
  t.after(harness.close);
  harness.playback.directory = () => directory;

  const response = await api(harness.base, `/api/playback/${ID}/7/seg-0-000002.m4s`, { user: "ada" });

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "segment");
  assert.deepEqual(harness.fetched, [{ id: ID, generation: "7", file: "seg-0-000002.m4s" }]);
});

test("a growing playlist is gzipped only when the request accepts it", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "routes-playback-playlist-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const playlist = `#EXTM3U\n#EXT-X-VERSION:7\n${Array.from(
    { length: 128 },
    (_, index) => `#EXTINF:4,\nsegment-${String(index).padStart(6, "0")}.m4s`,
  ).join("\n")}\n`;
  await writeFile(path.join(directory, "index-0.m3u8"), playlist);
  const harness = await mount();
  t.after(harness.close);
  harness.playback.directory = () => directory;

  for (const query of ["", `?airplay=${TOKEN}`]) {
    const compressed = await rawGetBody(harness.base, `/api/playback/${ID}/gen/index-0.m3u8${query}`, "ada", "gzip");
    assert.equal(compressed.status, 200);
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.equal(compressed.headers.vary, "Accept-Encoding");
    assert.equal(compressed.headers["cache-control"], "private, no-store");
    assert.equal(gunzipSync(compressed.body).toString(), playlist);

    const plain = await rawGetBody(harness.base, `/api/playback/${ID}/gen/index-0.m3u8${query}`, "ada");
    assert.equal(plain.status, 200);
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(plain.body.toString(), playlist);
    const refused = await rawGetBody(harness.base, `/api/playback/${ID}/gen/index-0.m3u8${query}`, "ada", "gzip;q=0, identity");
    assert.equal(refused.status, 200);
    assert.equal(refused.headers["content-encoding"], undefined);
    assert.equal(refused.body.toString(), playlist);
  }
});

test("Apple's player is given the media playlist of a PQ picture in place of the master", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "routes-playback-pq-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const media = '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000000,\nseg-0-000000.m4s\n';
  await writeFile(path.join(directory, "index-0.m3u8"), media);
  const harness = await mount(undefined, {
    airplayAccess: { create: () => undefined, television: () => undefined, remove: () => undefined, url: (_id: string, url: string) => `${url}?airplay=${TOKEN}` } as unknown as AirPlayAccess,
  });
  t.after(harness.close);
  harness.playback.directory = () => directory;
  let pq = true;
  harness.playback.pqPicture = (id: string) => id === ID && pq;
  const master = async (headers: Record<string, string>, query = "") => {
    const response = await fetch(`${harness.base}/api/playback/${ID}/3/master.m3u8${query}`, { headers: { "x-user": "ada", ...headers } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /mpegurl/);
    return response.text();
  };
  const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
  const apple: Array<Record<string, string>> = [
    { "user-agent": "AppleCoreMedia/1.0.0.22F76 (Apple TV; U; CPU OS 26_5 like Mac OS X; en_us)" },
    { "user-agent": safari, "x-playback-session-id": "9C1B1C3E-0000-4000-8000-000000000000" },
  ];
  const others: Array<Record<string, string>> = [
    { "user-agent": "okhttp/5.1.0" },
    { "user-agent": safari },
    { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" },
  ];
  // FFmpeg fills the master in only when it exits; both states are answered alike.
  for (const written of ["#EXTM3U\n", '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=211200,RESOLUTION=1280x720,CODECS="hvc1.2.4.L93.B01,ec-3"\nindex-0.m3u8\n']) {
    await writeFile(path.join(directory, "master.m3u8"), written);
    pq = true;
    for (const headers of apple) assert.equal(await master(headers), media);
    assert.equal(await master(apple[0]!, `?airplay=${TOKEN}`),
      media.replace("init.mp4", `init.mp4?airplay=${TOKEN}`).replace(".m4s", `.m4s?airplay=${TOKEN}`));
    for (const headers of others) assert.match(await master(headers), /#EXT-X-STREAM-INF:[^\n]*\nindex-0\.m3u8/);
    pq = false;
    for (const headers of apple) assert.match(await master(headers), /#EXT-X-STREAM-INF:[^\n]*\nindex-0\.m3u8/);
  }
});

test("a session whose media resource was removed is refused and stopped, while a sibling continues", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const doomed = harness.seedRemote();
  harness.playbackOwners.set("pb_doomed", { owner: ADA, resourceId: doomed });
  const alive = registry.mediaStream({ url: "https://example.test/sibling.mp4" } as StreamItem, ADA).resourceId;
  harness.playbackOwners.set("pb_alive", { owner: ADA, resourceId: alive });
  // The resource is revoked while the playback owner survives: the fail-closed guard must deny.
  registry.remove(doomed);

  const denied = await api(harness.base, "/api/playback/pb_doomed/preview", { user: "ada" });
  assert.equal(denied.status, 404);
  assert.ok(harness.stopped.includes("pb_doomed"), "the leaked session is stopped");
  assert.ok(harness.stopReasons.includes("revoked"), "a lost right is recorded as revocation");

  const ok = await api(harness.base, "/api/playback/pb_alive/preview", { user: "ada" });
  assert.equal(ok.status, 204, "the unrelated session is untouched");
});

test("the remote media proxy forwards HEAD and range and binds the resource owner", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const openCalls: Array<{ method: string; range?: string; owner: ResourceOwner }> = [];
  const sources = harness.mediaSources as unknown as {
    open(stream: StreamItem, owner: ResourceOwner, args: { method: string; range?: string }, signal?: AbortSignal): Promise<Response>;
    assertCurrent(): void;
  };
  sources.assertCurrent = () => undefined;
  sources.open = async (_stream, owner, args) => {
    openCalls.push({ method: args.method, range: args.range, owner });
    if (args.method === "HEAD") return new Response(null, { status: 206, headers: { "content-range": "bytes 0-9/10" } });
    const file = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const range = /^bytes=(\d+)-(\d*)$/.exec(args.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
    return new Response(file.subarray(start, end + 1), { status: 206, headers: { "content-range": `bytes ${start}-${end}/${file.length}`, "content-type": "video/mp4" } });
  };
  const resourceId = harness.seedRemote();

  const head = await api(harness.base, `/api/media/${resourceId}`, { method: "HEAD", user: "ada" });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get("cache-control"), "private, no-store");
  assert.equal(openCalls.at(-1)!.method, "HEAD");

  const ranged = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-2" } });
  assert.equal(ranged.status, 206);
  assert.deepEqual([...new Uint8Array(await ranged.arrayBuffer())], [1, 2, 3]);
  assert.equal(ranged.headers.get("content-range"), "bytes 0-2/10");
  assert.equal(openCalls.at(-1)!.range, "bytes=0-2", "the client's range reaches the scoped transport unchanged");
  assert.equal(openCalls.at(-1)!.owner.userId, ADA.userId, "the owner is the resource's, not the caller's");

  const denied = await api(harness.base, `/api/media/${resourceId}`, { user: "bob" });
  assert.equal(denied.status, 404, "the wrong session cannot read another owner's resource");
});

test("a ranged local media read returns the requested bytes", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "routes-playback-local-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const size = 3 * 1024 * 1024 + 17;
  const file = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) file[index] = (index * 31 + (index >> 8)) & 0xff;
  const target = path.join(directory, "film.mp4");
  await writeFile(target, file);
  const harness = await mount();
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `file://${target}` } as StreamItem, ADA).resourceId;
  const start = 1_234_567;
  const end = size - 1;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${start}-${end}` } });

  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(start, end + 1));
});

test("a local MKV whose Cues the TV player cannot reach is served with them pointed to", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "routes-playback-mkv-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixtures = path.join(import.meta.dirname, "..", "..", "test-fixtures", "matroska");
  const target = path.join(directory, "Zootropolis 2.mkv");
  await copyFile(path.join(fixtures, "cues-behind-second-seekhead.mkv"), target);
  const original = await readFile(target);
  const expected = await readFile(path.join(fixtures, "cues-behind-second-seekhead.served.mkv"));
  const harness = await mount();
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `file://${target}` } as StreamItem, ADA).resourceId;
  const get = (range?: string) => fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", ...(range ? { range } : {}) } });

  const whole = await get();
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.equal(whole.headers.get("content-type"), "video/x-matroska");
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), expected);

  // The player reads the head in pieces and jumps to the Cues at the end.
  for (const [start, end] of [[0, 99], [90, 130], [100, 199], [150, 4000], [5000, expected.length - 1]]) {
    const part = await get(`bytes=${start}-${end}`);
    assert.equal(part.status, 206, `bytes ${start}-${end}`);
    assert.equal(part.headers.get("content-range"), `bytes ${start}-${end}/${expected.length}`);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), expected.subarray(start, end + 1), `bytes ${start}-${end}`);
  }
  const open = await get("bytes=80-");
  assert.deepEqual(Buffer.from(await open.arrayBuffer()), expected.subarray(80));
  const suffix = await get("bytes=-100");
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), expected.subarray(-100));
  const outside = await get(`bytes=${expected.length + 10}-`);
  assert.equal(outside.status, 416);
  assert.equal(outside.headers.get("content-range"), `bytes */${expected.length}`);
  await outside.arrayBuffer();

  const head = await fetch(`${harness.base}/api/media/${resourceId}`, { method: "HEAD", headers: { "x-user": "ada", range: "bytes=0-99" } });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get("content-length"), "100");

  assert.deepEqual(await readFile(target), original, "the file on disk is never written");
});

test("a local MKV the player can already seek in is served as it is", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "routes-playback-mkv-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, "film.mkv");
  await copyFile(path.join(import.meta.dirname, "..", "..", "test-fixtures", "matroska", "cues-pointed.mkv"), target);
  const harness = await mount();
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `file://${target}` } as StreamItem, ADA).resourceId;
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada" } });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(target));
});

/** A media-server original that answers ranges the way Jellyfin does, counting every open. */
const rangedOriginal = (harness: Harness, size: number) => {
  const file = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) file[index] = (index * 31 + (index >> 8)) & 0xff;
  const opens: string[] = [];
  const sources = harness.mediaSources as unknown as {
    open(stream: StreamItem, owner: ResourceOwner, args: { method: string; range?: string }, signal?: AbortSignal): Promise<Response>;
    assertCurrent(): void;
  };
  sources.assertCurrent = () => undefined;
  sources.open = async (_stream, _owner, args) => {
    opens.push(args.range ?? "");
    const match = /^bytes=(\d+)-(\d*)$/.exec(args.range ?? "")!;
    const start = Number(match[1]);
    const end = Math.min(match[2] ? Number(match[2]) : size - 1, size - 1);
    return new Response(file.subarray(start, end + 1), { status: 206, headers: { "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${size}`, "content-type": "video/x-msvideo" } });
  };
  return { file, opens, sources };
};

/** What FFmpeg does on every jump: asks from an offset to the end, reads a little, hangs up. */
const readSome = async (
  harness: Harness,
  resourceId: string,
  from: number,
  bytes: number,
  afterClose?: () => void,
): Promise<Buffer> => {
  const controller = new AbortController();
  const closed = harness.waitForMediaClose(resourceId);
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${from}-` }, signal: controller.signal });
  assert.equal(response.status, 206);
  const reader = response.body!.getReader();
  const parts: Buffer[] = [];
  let got = 0;
  while (got < bytes) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
    got += value.length;
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await closed;
  afterClose?.();
  return Buffer.concat(parts).subarray(0, bytes);
};

test("a direct-play read of a media-server original goes straight to the source", async (t) => {
  const remoteReadAhead = new RemoteReadAhead();
  const harness = await mount(remoteReadAhead);
  t.after(harness.close);
  const size = 5 * 1024 * 1024 + 123;
  const { file, opens } = rangedOriginal(harness, size);
  const resourceId = harness.seedRemote();

  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  assert.equal(first.status, 206);
  assert.equal(first.headers.get("content-range"), `bytes 0-${size - 1}/${size}`);
  assert.equal(first.headers.get("content-length"), String(size));
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), file);
  assert.deepEqual(opens, ["bytes=0-"]);

  const second = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=3000000-" } });
  assert.equal(second.status, 206);
  assert.equal(second.headers.get("content-range"), `bytes 3000000-${size - 1}/${size}`);
  assert.equal(second.headers.get("content-length"), String(size - 3000000));
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), file.subarray(3000000));
  assert.deepEqual(opens, ["bytes=0-", "bytes=3000000-"]);
  assert.equal(remoteReadAhead.size, 0);
});

test("an OpenDML probe jumping between the super index and the index chunks costs a few media-server reads, not one per jump", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const size = 6 * 1024 * 1024;
  const { file, opens } = rangedOriginal(harness, size);
  const resourceId = harness.seedRemote();
  const indexAt = size - 3 * 1024 * 1024;

  assert.deepEqual(await readSome(harness, resourceId, 0, 4096), file.subarray(0, 4096));
  for (let entry = 0; entry < 40; entry += 1) {
    const header = 260 + entry * 16;
    assert.deepEqual(await readSome(harness, resourceId, header, 16), file.subarray(header, header + 16));
    const chunk = indexAt + entry * 65_536;
    assert.deepEqual(await readSome(harness, resourceId, chunk, 32_768), file.subarray(chunk, chunk + 32_768));
  }

  assert.ok(opens.length <= 5, `80 jumps asked the media server ${opens.length} times: ${opens.join(", ")}`);
  assert.ok(opens.every((range) => /^bytes=\d+-\d+$/.test(range)), `a reader that hung up was handed the rest of the film: ${opens.join(", ")}`);
  // A conversion opening the same film again reads what the probe already holds.
  const before = opens.length;
  assert.deepEqual(await readSome(harness, resourceId, 0, 4096), file.subarray(0, 4096));
  assert.equal(opens.length, before);
});

test("a read longer than the blocks continues as one ordinary transfer and returns every byte", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const size = 5 * 1024 * 1024 + 123;
  const { file, opens } = rangedOriginal(harness, size);
  const resourceId = harness.seedRemote();

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=1000-" } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), `bytes 1000-${size - 1}/${size}`);
  assert.equal(response.headers.get("content-length"), String(size - 1000));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(1000));
  assert.deepEqual(opens, ["bytes=1000-1049575", "bytes=1049576-2098151", "bytes=2098152-"]);
});

test("a reader that hangs up after a jump is not handed the rest of the film", async (t) => {
  // Small blocks fit in the socket's buffer the way a megabyte does on a container's loopback,
  // so both are written out before the server can see the reader has gone.
  const harness = await mount(new RemoteReadAhead(4096), { internalMediaRequest: () => true });
  t.after(harness.close);
  const { opens } = rangedOriginal(harness, 64 * 1024);
  const resourceId = harness.seedRemote();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await readSome(harness, resourceId, 100, 8192);
  // Advance the grace period after the server has observed the reader disconnect.
  t.mock.timers.runAll();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(opens, ["bytes=100-4195", "bytes=4196-8291"]);
});

test("a held block is still refused to an owner whose access was withdrawn", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const { opens, sources } = rangedOriginal(harness, 2 * 1024 * 1024);
  const resourceId = harness.seedRemote();
  await readSome(harness, resourceId, 0, 100);
  // The first reader may already have started the next block before it hung up.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const before = opens.length;
  sources.assertCurrent = () => { throw new ResourceError(404, "RESOURCE_NOT_FOUND"); };

  const denied = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=200-" } });
  assert.equal(denied.status, 404);
  assert.equal(opens.length, before, "the denied read reached nothing upstream");
});

/** An addon host on this machine that answers ranges, counting every request it is asked. */
const addonHost = async (
  t: { after(fn: () => unknown): unknown },
  body: Buffer,
  contentType = "video/x-msvideo",
  holdAfterBytes?: number,
) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const ranges: string[] = [];
  const held: Array<() => void> = [];
  let resolveClosed = () => {};
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });
  const server = http.createServer((req, res) => {
    res.once("close", resolveClosed);
    ranges.push(String(req.headers.range ?? ""));
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
    // An ETag, as a file host sends: it vouches that another session of the link reads the same file.
    if (!match) { res.writeHead(200, { "content-type": contentType, "content-length": body.length, etag: "\"film\"" }); return void res.end(body); }
    const start = Number(match[1]);
    const end = Math.min(match[2] ? Number(match[2]) : body.length - 1, body.length - 1);
    res.writeHead(206, { "content-type": contentType, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${body.length}`, "accept-ranges": "bytes", etag: "\"film\"" });
    const heldEnd = holdAfterBytes === undefined ? end : Math.min(end, start + holdAfterBytes - 1);
    res.write(body.subarray(start, heldEnd + 1));
    if (heldEnd === end) return void res.end();
    held.push(() => { if (!res.destroyed) res.end(body.subarray(heldEnd + 1, end + 1)); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.avi`,
    ranges,
    closed,
    releaseHeld: () => held.shift()?.(),
  };
};

/** Every 4 bytes carry their own offset (mixed), so a body shifted by any whole block -- 64 KiB,
 *  a WebKit lead -- never compares equal to the bytes that were asked for. */
const filmBytes = (size: number) => {
  const file = Buffer.alloc(size);
  for (let index = 0; index + 4 <= size; index += 4) file.writeUInt32LE(((index * 2654435761) ^ (index >>> 7)) >>> 0, index);
  for (let index = size - (size % 4); index < size; index += 1) file[index] = index & 0xff;
  return file;
};

test("a direct-play read of an addon source goes straight to the host", async (t) => {
  const remoteReadAhead = new RemoteReadAhead();
  const harness = await mount(remoteReadAhead);
  t.after(harness.close);
  const file = filmBytes(5 * 1024 * 1024 + 123);
  const host = await addonHost(t, file);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("x-accel-buffering"), "no", "a reverse proxy must pass the film through, not stage it");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file);
  assert.deepEqual(host.ranges, ["bytes=0-"]);
  assert.equal(remoteReadAhead.size, 0);
});

test("a response destroyed during backpressure stops the source transfer instead of waiting for drain", { timeout: 10_000 }, async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const host = await addonHost(t, filmBytes(32 * 1024 * 1024));
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const url = new URL(harness.base);
  const response = new Promise<http.IncomingMessage>((resolve, reject) => {
    const request = http.request({
      host: url.hostname,
      port: url.port,
      path: `/api/media/${resourceId}`,
      headers: { "x-user": "ada" },
    }, resolve);
    request.once("error", reject);
    request.end();
  });
  const reply = await response;
  await new Promise<void>((resolve) => reply.once("data", () => { reply.pause(); resolve(); }));
  reply.destroy();

  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error("the source transfer stayed open")), 2_000);
    timer.unref();
  });
  await Promise.race([host.closed, timeout]);
});

test("an addon film probed by jumping between its header and its index asks the host a few times, not once per jump", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const size = 6 * 1024 * 1024;
  const file = filmBytes(size);
  const host = await addonHost(t, file, "video/x-msvideo", 64 * 1024);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const indexAt = size - 3 * 1024 * 1024;

  assert.deepEqual(await readSome(harness, resourceId, 0, 4096, host.releaseHeld), file.subarray(0, 4096));
  for (let entry = 0; entry < 40; entry += 1) {
    const header = 260 + entry * 16;
    assert.deepEqual(await readSome(harness, resourceId, header, 16, host.releaseHeld), file.subarray(header, header + 16));
    const chunk = indexAt + entry * 65_536;
    assert.deepEqual(await readSome(harness, resourceId, chunk, 32_768, host.releaseHeld), file.subarray(chunk, chunk + 32_768));
  }

  assert.ok(host.ranges.length <= 5, `80 jumps asked the host ${host.ranges.length} times: ${host.ranges.join(", ")}`);
  assert.ok(host.ranges.every((range) => /^bytes=\d+-\d+$/.test(range)), `a reader that hung up was handed the rest of the film: ${host.ranges.join(", ")}`);
});

test("an addon read longer than the blocks is handed on to the host from where they end", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  // Far enough from the end that the read is not kept to it (see READ_AHEAD_TAIL).
  const size = 12 * 1024 * 1024 + 123;
  const file = filmBytes(size);
  const host = await addonHost(t, file);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=1000-" } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), `bytes 1000-${size - 1}/${size}`);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(1000));
  // The first block starts at the 64 KiB boundary below the read, where WebKit would ask.
  assert.deepEqual(host.ranges, ["bytes=0-1048575", "bytes=1048576-2097151", "bytes=2097152-"]);
});

test("an addon host that has gone quiet is given up on after one header wait, and the next read waits less", async (t) => {
  const quiet = new Map<string, number>();
  const harness = await mount(new RemoteReadAhead(), {
    SOURCE_HEADER_MS: 400, SOURCE_QUIET_HEADER_MS: 100,
    noteSourceQuiet: (key: string) => { quiet.set(key, Date.now()); },
    sourceIsQuiet: (key: string) => quiet.has(key),
    internalMediaRequest: () => true,
  });
  t.after(harness.close);
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const asked: string[] = [];
  const hung = http.createServer((req) => { asked.push(String(req.headers.range ?? "")); });
  hung.listen(0, "127.0.0.1");
  await once(hung, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; hung.closeAllConnections(); hung.close(); });
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(hung.address() as AddressInfo).port}/film.avi` } as StreamItem, ADA).resourceId;

  const first = Date.now();
  const one = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=2048-2079" } });
  const waited = Date.now() - first;
  assert.ok(one.status >= 400);
  assert.ok(waited < 1_000, `the first read waited ${waited} ms, more than one header timeout`);
  const second = Date.now();
  const two = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=2080-2111" } });
  const again = Date.now() - second;
  assert.ok(two.status >= 400);
  assert.ok(again < 300, `the next read waited ${again} ms though the host was known to be quiet`);
});

test("an addon block the host cuts short is picked up where it stopped", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(3 * 1024 * 1024);
  const asked: string[] = [];
  const host = http.createServer((req, res) => {
    asked.push(String(req.headers.range ?? ""));
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""))!;
    const start = Number(match[1]);
    const end = Math.min(match[2] ? Number(match[2]) : file.length - 1, file.length - 1);
    res.writeHead(206, { "content-type": "video/x-msvideo", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    // The first read is cut a little way in, as these hosts do on a large file.
    if (asked.length === 1) { res.write(file.subarray(start, start + 5000)); setTimeout(() => res.destroy(), 20); return; }
    res.end(file.subarray(start, end + 1));
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; host.closeAllConnections(); host.close(); });
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(host.address() as AddressInfo).port}/film.avi` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-9999" } });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(0, 10_000), "the range comes back whole, not truncated");
});

for (const [shape, headers] of [["a player's", { "user-agent": "okhttp/5.1.0" }], ["a media server's", { "x-internal": "1" }]] as const) {
  test(`${shape} transfer that breaks off once is picked up at once, and a second break waits`, async (t) => {
    // One break is a hiccup: waiting 400 ms before asking again was a stall on screen. A host that
    // keeps breaking still gets its backoff.
    const pauses: number[] = [];
    const harness = await mount(new RemoteReadAhead(), { sleep: async (ms: number) => { pauses.push(ms); }, internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
    t.after(harness.close);
    const file = filmBytes(40 * 1024 * 1024);
    let broken = 0;
    const host = await scriptedHost(t, (req, res) => {
      const part = partOf(file, String(req.headers.range));
      res.writeHead(206, part.headers);
      // The long transfer breaks twice, a little way in each time; blocks are left alone.
      if (part.end - part.start > 2 * 1024 * 1024 && broken < 2) {
        broken += 1;
        res.write(file.subarray(part.start, part.start + 300_000));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      res.end(file.subarray(part.start, part.end + 1));
    });
    const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
    const from = 6 * 1024 * 1024;
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", ...headers, range: `bytes=${from}-` } });
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(from), "every byte, across both breaks");
    assert.equal(broken, 2);
    // The second break waits as long as it did before the first was picked up at once (from the
    // fresh Claude review: a one-connection host needs that time to let the old connection go).
    // As on main: a shared read (the player's ranged read) waits a flat 400 ms, the ordinary
    // transfer 400 ms more with each break (from the fresh Claude review of the TV fixes).
    const wait = shape === "a player's" ? 400 : 800;
    assert.deepEqual(pauses.filter((ms) => ms !== 0), [wait], `one pause, before the second pick-up only: ${JSON.stringify(pauses)} ${JSON.stringify(host.ranges)}`);
  });
}

for (const [shape, headers] of [["a player's", { "user-agent": "okhttp/5.1.0" }], ["a media server's", { "x-internal": "1" }]] as const) {
  test(`${shape} transfer picked up at once from a host not ready for it yet is asked again after the old wait`, async (t) => {
    // A host still letting the broken connection go may answer the immediate pick-up "busy"; the
    // 400 ms wait used to cover that, so it still does, once.
    const pauses: number[] = [];
    const harness = await mount(new RemoteReadAhead(), { sleep: async (ms: number) => { pauses.push(ms); }, internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
    t.after(harness.close);
    const file = filmBytes(40 * 1024 * 1024);
    let long = 0;
    const host = await scriptedHost(t, (req, res) => {
      const part = partOf(file, String(req.headers.range));
      if (part.end - part.start > 2 * 1024 * 1024) {
        long += 1;
        if (long === 1) {
          res.writeHead(206, part.headers);
          res.write(file.subarray(part.start, part.start + 300_000));
          setTimeout(() => res.destroy(), 20);
          return;
        }
        if (long === 2) return void res.writeHead(503, { "retry-after": "1" }).end();
      }
      res.writeHead(206, part.headers);
      res.end(file.subarray(part.start, part.end + 1));
    });
    const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
    const from = 6 * 1024 * 1024;
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", ...headers, range: `bytes=${from}-` } });
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(from), "every byte, after the busy answer");
    assert.equal(long, 3, `asked at once, then once more: ${JSON.stringify(host.ranges)}`);
    assert.deepEqual(pauses.filter((ms) => ms !== 0), [400]);
  });
}

for (const [shape, headers] of [["a player's", { "user-agent": "okhttp/5.1.0" }], ["a media server's", { "x-internal": "1" }]] as const) {
  test(`${shape} transfer picked up at once from a host that answers with the old part is asked again after the old wait`, async (t) => {
    // From the Grok review: a one-connection host may answer the overlapping pick-up with the
    // part it was still sending; that is the host busy, as a 503 is, not the end of the film.
    const pauses: number[] = [];
    const harness = await mount(new RemoteReadAhead(), { sleep: async (ms: number) => { pauses.push(ms); }, internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
    t.after(harness.close);
    const file = filmBytes(40 * 1024 * 1024);
    let long = 0;
    let firstStart = 0;
    const host = await scriptedHost(t, (req, res) => {
      const part = partOf(file, String(req.headers.range));
      if (part.end - part.start > 2 * 1024 * 1024) {
        long += 1;
        if (long === 1) {
          firstStart = part.start;
          res.writeHead(206, part.headers);
          res.write(file.subarray(part.start, part.start + 300_000));
          setTimeout(() => res.destroy(), 20);
          return;
        }
        if (long === 2) {
          const stale = partOf(file, `bytes=${firstStart}-`);
          res.writeHead(206, stale.headers);
          return void res.end(file.subarray(stale.start, stale.end + 1));
        }
      }
      res.writeHead(206, part.headers);
      res.end(file.subarray(part.start, part.end + 1));
    });
    const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
    const from = 6 * 1024 * 1024;
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", ...headers, range: `bytes=${from}-` } });
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(from), "every byte, after the old part");
    assert.equal(long, 3, `asked at once, then once more: ${JSON.stringify(host.ranges)}`);
    assert.deepEqual(pauses.filter((ms) => ms !== 0), [400]);
  });
}

test("a player's transfer picked up at once and reset before it answers gets the old wait, not a round of refusal tries first", async (t) => {
  // From the fresh Claude review: the immediate pick-up is asked once; a reset there goes to the
  // 400 ms wait and only then to the refusal tries.
  const pauses: number[] = [];
  const harness = await mount(new RemoteReadAhead(), { sleep: async (ms: number) => { pauses.push(ms); } });
  t.after(harness.close);
  const file = filmBytes(40 * 1024 * 1024);
  let long = 0;
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range));
    if (part.end - part.start > 2 * 1024 * 1024) {
      long += 1;
      if (long === 1) {
        res.writeHead(206, part.headers);
        res.write(file.subarray(part.start, part.start + 300_000));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      if (long === 2) return void req.socket.destroy();
    }
    res.writeHead(206, part.headers);
    res.end(file.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
  const from = 6 * 1024 * 1024;
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": "okhttp/5.1.0", range: `bytes=${from}-` } });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(from), "every byte, after the reset");
  assert.equal(long, 3, `asked at once, then once more: ${JSON.stringify(host.ranges)}`);
  assert.deepEqual(pauses.filter((ms) => ms !== 0), [400]);
});

for (const [shape, headers] of [["a player's", { "user-agent": "okhttp/5.1.0" }], ["a media server's", { "x-internal": "1" }]] as const) {
  test(`${shape} transfer picked up at once from a busy remembered address does not ask the source itself at once`, async (t) => {
    // From the fresh Claude review: the attempt at once found the address the source redirected
    // to busy, forgot it and asked the source (a debrid resolver) again in the same instant.
    const pauses: number[] = [];
    const harness = await mount(new RemoteReadAhead(), { sleep: async (ms: number) => { pauses.push(ms); }, internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
    t.after(harness.close);
    const file = filmBytes(40 * 1024 * 1024);
    let long = 0;
    let resolved = 0;
    const host = await scriptedHost(t, (req, res) => {
      if (req.url === "/go") { resolved += 1; return void res.writeHead(302, { location: "/film.avi" }).end(); }
      const part = partOf(file, String(req.headers.range));
      if (part.end - part.start > 2 * 1024 * 1024) {
        long += 1;
        if (long === 1) {
          res.writeHead(206, part.headers);
          res.write(file.subarray(part.start, part.start + 300_000));
          setTimeout(() => res.destroy(), 20);
          return;
        }
        if (long === 2) return void res.writeHead(503, { "retry-after": "1" }).end();
      }
      res.writeHead(206, part.headers);
      res.end(file.subarray(part.start, part.end + 1));
    });
    const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;
    // The start of the film, looked at, makes the address it landed on remembered.
    const head = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", ...headers, range: "bytes=0-65535" } });
    assert.deepEqual(Buffer.from(await head.arrayBuffer()), file.subarray(0, 65536));
    const before = resolved;
    const from = 6 * 1024 * 1024;
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", ...headers, range: `bytes=${from}-` } });
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(from), "every byte, after the busy answer");
    assert.equal(long, 3, `asked at once, then once more: ${JSON.stringify(host.ranges)}`);
    assert.deepEqual(pauses.filter((ms) => ms !== 0), [400]);
    assert.equal(resolved - before, 0, "the source itself was not asked again: the remembered address was kept");
  });
}

for (const [shape, headers] of [["a player's", { "user-agent": "okhttp/5.1.0" }], ["a media server's", { "x-internal": "1" }]] as const) {
  test(`${shape} transfer picked up at once from a silent remembered address lets the address go and asks the source at once`, async (t) => {
    // From the Grok review: the remembered address's half wait ran out, the pick-up slept and asked
    // it again for another half wait, then the source for a whole one: about 45 s on a hung CDN.
    // From the Claude review of that fix: ending the read there gave up main's recovery.
    const pauses: number[] = [];
    const harness = await mount(new RemoteReadAhead(), { SOURCE_HEADER_MS: 400, sleep: async (ms: number) => { pauses.push(ms); }, internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
    t.after(harness.close);
    const file = filmBytes(40 * 1024 * 1024);
    let long = 0;
    let resolved = 0;
    const host = await scriptedHost(t, (req, res) => {
      if (req.url === "/go") { resolved += 1; return void res.writeHead(302, { location: "/film.avi" }).end(); }
      const part = partOf(file, String(req.headers.range));
      if (part.end - part.start > 2 * 1024 * 1024) {
        long += 1;
        if (long === 1) {
          res.writeHead(206, part.headers);
          res.write(file.subarray(part.start, part.start + 300_000));
          setTimeout(() => res.destroy(), 20);
          return;
        }
        if (long === 2) return; // takes the pick-up, never answers
      }
      res.writeHead(206, part.headers);
      res.end(file.subarray(part.start, part.end + 1));
    });
    const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;
    const head = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", ...headers, range: "bytes=0-65535" } });
    assert.deepEqual(Buffer.from(await head.arrayBuffer()), file.subarray(0, 65536));
    const from = 6 * 1024 * 1024;
    const before = resolved;
    const started = Date.now();
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", ...headers, range: `bytes=${from}-` } });
    assert.equal(response.status, 206);
    // Timed to the first byte the pick-up brings, past the 300 000 the dropped read gave: the
    // tens of megabytes after it take as long as the runner's disk and loopback do.
    const chunks: Buffer[] = [];
    let received = 0;
    let pickedUpMs: number | undefined;
    for await (const chunk of response.body!) {
      chunks.push(Buffer.from(chunk));
      received += chunk.byteLength;
      if (pickedUpMs === undefined && received > 300_000) pickedUpMs = Date.now() - started;
    }
    assert.deepEqual(Buffer.concat(chunks), file.subarray(from), "every byte, the source picked it up");
    assert.ok(pickedUpMs !== undefined && pickedUpMs < 2 * 400, `within one header wait and a little: ${pickedUpMs} ms`);
    assert.equal(long, 3, `the silent address once, then the source once: ${JSON.stringify(host.ranges)}`);
    assert.equal(resolved - before, 1, "the silent address was let go of and the source itself asked");
    assert.deepEqual(pauses.filter((ms) => ms !== 0), [], "asked at once, no wait for a busy host");
  });
}

test("the TV's first read, picked up at once from a host that never answers, ends after one header wait", async (t) => {
  // From the DeepSeek review: the TV's read from the start (no Range) is a plain transfer, and its
  // pick-up had no header wait of its own: a host that took it and never answered held it for minutes.
  const harness = await mount(new RemoteReadAhead(), { SOURCE_HEADER_MS: 300 });
  t.after(harness.close);
  const file = filmBytes(40 * 1024 * 1024);
  let long = 0;
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range ?? "bytes=0-"));
    if (part.end - part.start > 2 * 1024 * 1024) {
      long += 1;
      if (long === 1) {
        res.writeHead(206, part.headers);
        res.write(file.subarray(part.start, part.start + 300_000));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      return; // takes the connection, never answers
    }
    res.writeHead(206, part.headers);
    res.end(file.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
  const started = Date.now();
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": "okhttp/5.1.0" } });
  await assert.rejects(response.arrayBuffer(), "the response is cut");
  assert.ok(Date.now() - started < 5_000, `ended after ${Date.now() - started} ms`);
  assert.equal(long, 2, `asked once at once, and not again after its wait: ${JSON.stringify(host.ranges)}`);
});

test("a player's transfer picked up at once from a host that never answers waits one header wait, not two", async (t) => {
  // From the Grok review: the immediate pick-up of a shared read that ran out its header wait was
  // asked again for a second full wait.
  const harness = await mount(new RemoteReadAhead(), { SOURCE_HEADER_MS: 300 });
  t.after(harness.close);
  const file = filmBytes(40 * 1024 * 1024);
  let long = 0;
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range));
    if (part.end - part.start > 2 * 1024 * 1024) {
      long += 1;
      if (long === 1) {
        res.writeHead(206, part.headers);
        res.write(file.subarray(part.start, part.start + 300_000));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      return; // takes the connection, never answers
    }
    res.writeHead(206, part.headers);
    res.end(file.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
  const from = 6 * 1024 * 1024;
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": "okhttp/5.1.0", range: `bytes=${from}-` } });
  assert.equal(response.status, 206);
  await assert.rejects(response.arrayBuffer(), "the response is cut");
  assert.equal(long, 2, `asked once at once, and not again after its wait: ${JSON.stringify(host.ranges)}`);
});

test("a media-server block that breaks off is picked up where it stopped", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(3 * 1024 * 1024);
  const opens: string[] = [];
  const sources = harness.mediaSources as unknown as {
    open(stream: StreamItem, owner: ResourceOwner, args: { method: string; range?: string }, signal?: AbortSignal): Promise<Response>;
    assertCurrent(): void;
  };
  sources.assertCurrent = () => undefined;
  sources.open = async (_stream, _owner, args) => {
    opens.push(args.range ?? "");
    const match = /^bytes=(\d+)-(\d*)$/.exec(args.range ?? "")!;
    const start = Number(match[1]);
    const end = Math.min(match[2] ? Number(match[2]) : file.length - 1, file.length - 1);
    const headers = { "content-range": `bytes ${start}-${end}/${file.length}`, "content-type": "video/x-msvideo" };
    if (opens.length > 1) return new Response(file.subarray(start, end + 1), { status: 206, headers });
    const cut = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(file.subarray(start, start + 5000))); controller.error(new Error("reset")); } });
    return new Response(cut, { status: 206, headers });
  };
  const resourceId = harness.seedRemote();

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-9999" } });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(0, 10_000), "the range comes back whole, not truncated");
});

test("an addon manifest named by its address keeps the ordinary transfer whatever type it is served as", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const host = await addonHost(t, Buffer.from("#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n"), "application/octet-stream");
  const resourceId = registry.mediaStream({ url: host.url.replace("film.avi", "index.m3u8") } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  assert.match(await response.text(), /\/api\/media\//, "the segment is proxied, not handed out raw");
  assert.ok(host.ranges.every((range) => !/^bytes=\d+-\d+$/.test(range)), `the manifest was read as a block: ${host.ranges.join(", ")}`);
});

/** An addon host whose every answer the test scripts, by the order it was asked in. */
const scriptedHost = async (t: { after(fn: () => unknown): unknown }, answer: (req: http.IncomingMessage, res: http.ServerResponse, index: number) => void) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const ranges: string[] = [];
  const server = http.createServer((req, res) => { ranges.push(String(req.headers.range ?? "")); answer(req, res, ranges.length - 1); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ranges };
};

const partOf = (file: Buffer, range: string) => {
  const match = /^bytes=(\d+)-(\d*)$/.exec(range)!;
  const start = Number(match[1]);
  const end = Math.min(match[2] ? Number(match[2]) : file.length - 1, file.length - 1);
  return { start, end, headers: { "content-type": "video/x-msvideo", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` } };
};

interface TrackedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
}

const trackedHost = async (
  t: { after(fn: () => unknown): unknown },
  answer: (req: http.IncomingMessage, res: http.ServerResponse, index: number) => void,
) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const requests: TrackedRequest[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: String(req.method), path: String(req.url ?? "/"), headers: req.headers });
    answer(req, res, requests.length - 1);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(async () => {
    delete process.env.ALLOW_PRIVATE_ADDONS;
    await close();
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close };
};

const answerPart = (req: http.IncomingMessage, res: http.ServerResponse, file: Buffer, contentType = "video/x-msvideo") => {
  const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (!range) {
    res.writeHead(200, { "content-type": contentType, "content-length": file.length });
    return void res.end(file);
  }
  const part = partOf(file, String(req.headers.range));
  res.writeHead(206, { ...part.headers, "content-type": contentType });
  res.end(file.subarray(part.start, part.end + 1));
};

/** The body a client really received, or null when the transfer was cut rather than answered. */
const bodyOf = async (response: Response): Promise<Buffer | null> => Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)))
  .subarray(0) as Buffer;

test("a redirected addon source is asked directly on the next read", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.avi" }); return void res.end(); }
    answerPart(req, res, file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-127" } });
  assert.equal(first.status, 206);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), file.subarray(0, 128));
  const second = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=128-255" } });
  assert.equal(second.status, 206);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), file.subarray(128, 256));

  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/film.avi", "/film.avi"]);
});

test("a refused remembered addon source falls back and replaces the record", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  let fileRequests = 0;
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.avi" }); return void res.end(); }
    fileRequests += 1;
    if (fileRequests === 2) return void res.writeHead(403).end();
    answerPart(req, res, file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-127" } });
  assert.equal(first.status, 206);
  await first.arrayBuffer();
  const second = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=128-255" } });
  assert.equal(second.status, 206);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), file.subarray(128, 256));
  const third = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=256-383" } });
  assert.equal(third.status, 206);
  await third.arrayBuffer();

  assert.deepEqual(host.requests.map((request) => request.path), [
    "/go", "/film.avi",
    "/film.avi", "/go", "/film.avi",
    "/film.avi",
  ]);
});

test("another session of the same link asks the remembered address at once", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.avi" }); return void res.end(); }
    answerPart(req, res, file);
  });
  const earlier = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;
  await (await fetch(`${harness.base}/api/media/${earlier}`, { headers: { "x-user": "ada", range: "bytes=0-127" } })).arrayBuffer();
  const later = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;
  assert.notEqual(later, earlier);

  const read = await fetch(`${harness.base}/api/media/${later}`, { headers: { "x-user": "ada", range: "bytes=128-255" } });
  assert.equal(read.status, 206);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), file.subarray(128, 256));
  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/film.avi", "/film.avi"]);
});

test("a playlist told apart only by its first bytes is not remembered from a HEAD or a later range", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const playlist = Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4,\nseg-1.ts\n#EXT-X-ENDLIST\n");
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/stream" }); return void res.end(); }
    res.writeHead(200, { "content-type": "text/plain", "content-length": playlist.length });
    res.end(req.method === "HEAD" ? undefined : playlist);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  await fetch(`${harness.base}/api/media/${resourceId}`, { method: "HEAD", headers: { "x-user": "ada" } });
  const read = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada" } });
  assert.match(await read.text(), /^#EXTM3U/);

  assert.deepEqual(host.requests.map((request) => `${request.method} ${request.path}`), ["HEAD /go", "HEAD /stream", "GET /go", "GET /stream"]);
});

test("a remembered address that serves the film as a plain download is still used", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.bin" }); return void res.end(); }
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range)) ?? [];
    res.writeHead(206, { "content-type": "application/octet-stream", "accept-ranges": "bytes", "content-range": `bytes ${from}-${to}/${file.length}`, "content-length": Number(to) - Number(from) + 1 });
    res.end(file.subarray(Number(from), Number(to) + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  for (const range of ["bytes=0-127", "bytes=128-255", "bytes=256-383"]) {
    const read = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range } });
    assert.equal(read.status, 206);
    await read.arrayBuffer();
  }
  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/film.bin", "/film.bin", "/film.bin"]);
});

test("a remembered addon source answering with a page falls back and replaces the record", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  let fileRequests = 0;
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.avi" }); return void res.end(); }
    fileRequests += 1;
    if (fileRequests === 2) { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return void res.end("<html>This link has expired.</html>"); }
    answerPart(req, res, file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-127" } });
  await first.arrayBuffer();
  const second = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=128-255" } });
  assert.equal(second.status, 206);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), file.subarray(128, 256));

  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/film.avi", "/film.avi", "/go", "/film.avi"]);
});

test("an unreachable remembered addon source falls back and replaces the record", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  const dead = await trackedHost(t, (req, res) => answerPart(req, res, file));
  let redirect = true;
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") {
      res.writeHead(302, { location: redirect ? `${dead.base}/film.avi` : "/replacement.avi" });
      return void res.end();
    }
    answerPart(req, res, file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-127" } });
  assert.equal(first.status, 206);
  await first.arrayBuffer();
  await dead.close();
  redirect = false;

  const second = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=128-255" } });
  assert.equal(second.status, 206);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), file.subarray(128, 256));
  const third = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=256-383" } });
  assert.equal(third.status, 206);
  await third.arrayBuffer();

  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/go", "/replacement.avi", "/replacement.avi"]);
});

test("a remembered addon source on another origin receives no addon request headers", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  const target = await trackedHost(t, (req, res) => answerPart(req, res, file));
  const resolver = await trackedHost(t, (_req, res) => {
    res.writeHead(302, { location: `${target.base}/film.avi` });
    res.end();
  });
  const resourceId = registry.mediaStream({
    url: `${resolver.base}/go`,
    behaviorHints: { proxyHeaders: { request: { authorization: "Bearer addon-secret" } } },
  } as StreamItem, ADA).resourceId;

  for (const range of ["bytes=0-127", "bytes=128-255"]) {
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range } });
    assert.equal(response.status, 206);
    await response.arrayBuffer();
  }

  assert.equal(resolver.requests.length, 1, "the landing is used instead of asking the resolver again");
  assert.equal(target.requests.length, 2);
  assert.ok(target.requests.every((request) => request.headers.authorization === undefined));
});

test("a non-redirecting addon source keeps its request count", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  const host = await trackedHost(t, (req, res) => answerPart(req, res, file));
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

  for (const range of ["bytes=0-127", "bytes=128-255"]) {
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range } });
    assert.equal(response.status, 206);
    await response.arrayBuffer();
  }

  assert.deepEqual(host.requests.map((request) => request.path), ["/film.avi", "/film.avi"]);
});

test("a redirected addon playlist is not remembered", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const playlist = Buffer.from("#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n");
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/index.m3u8" }); return void res.end(); }
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "content-length": playlist.length });
    res.end(playlist);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /\/api\/media\//);
  }

  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/index.m3u8", "/go", "/index.m3u8"]);
});

test("a remembered addon source is used by bounded read-ahead", async (t) => {
  const harness = await mount(new RemoteReadAhead(64), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(1_024);
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.avi" }); return void res.end(); }
    answerPart(req, res, file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-31" } });
  assert.equal(first.status, 206);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), file.subarray(0, 32));
  const second = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=128-159" } });
  assert.equal(second.status, 206);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), file.subarray(128, 160));

  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/film.avi", "/film.avi"]);
});

test("a remembered addon source is used when a broken transfer resumes", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.avi" }); return void res.end(); }
    const part = partOf(file, String(req.headers.range));
    res.writeHead(206, part.headers);
    if (host.requests.filter((request) => request.path === "/film.avi").length === 1) {
      res.write(file.subarray(part.start, part.start + 100));
      setTimeout(() => res.destroy(), 10);
      return;
    }
    res.end(file.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-255" } });
  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file);
  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/film.avi", "/film.avi"]);
});

test("a remembered addon source that redirects again replaces the record without asking the original", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/old.avi" }); return void res.end(); }
    if (req.url === "/old.avi") { res.writeHead(302, { location: "/new.avi" }); return void res.end(); }
    answerPart(req, res, file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  for (const range of ["bytes=0-127", "bytes=128-255", "bytes=256-383"]) {
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range } });
    assert.equal(response.status, 206);
    await response.arrayBuffer();
  }

  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/old.avi", "/new.avi", "/new.avi", "/new.avi"]);
});

test("a remembered addon source that times out falls back within the shared header wait", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { SOURCE_HEADER_MS: 400, SOURCE_QUIET_HEADER_MS: 100 });
  t.after(harness.close);
  const file = filmBytes(1_024);
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.avi" }); return void res.end(); }
    const fileRequest = host.requests.filter((request) => request.path === "/film.avi").length;
    if (fileRequest === 2) return;
    answerPart(req, res, file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-127" } });
  assert.equal(first.status, 206);
  await first.arrayBuffer();
  const started = Date.now();
  const second = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=128-255" } });
  assert.equal(second.status, 206);
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), file.subarray(128, 256));
  assert.ok(Date.now() - started < 500, "the fallback does not get another full header wait");
  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/film.avi", "/film.avi", "/go", "/film.avi"]);
});

test("a remembered addon source answering 416 is passed through without a fallback", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(1_024);
  let fileRequests = 0;
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/film.avi" }); return void res.end(); }
    fileRequests += 1;
    if (fileRequests === 2) {
      res.writeHead(416, { "content-range": `bytes */${file.length}` });
      return void res.end();
    }
    answerPart(req, res, file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-127" } });
  assert.equal(first.status, 206);
  await first.arrayBuffer();
  const refused = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=2048-" } });
  assert.equal(refused.status, 416);
  assert.equal(refused.headers.get("content-range"), `bytes */${file.length}`);
  const third = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=128-255" } });
  assert.equal(third.status, 206);
  await third.arrayBuffer();

  assert.deepEqual(host.requests.map((request) => request.path), ["/go", "/film.avi", "/film.avi", "/film.avi"]);
});

test("an addon hand-over that answers the wrong part never reaches the viewer as the range promised", async (t) => {
  const harness = await mount(new RemoteReadAhead(64), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await scriptedHost(t, (req, res, index) => {
    const part = partOf(file, String(req.headers.range));
    if (index === 0) { res.writeHead(206, part.headers); res.write(file.subarray(0, 40)); setTimeout(() => res.destroy(), 10); return; }
    res.writeHead(200, { "content-type": "video/x-msvideo", "content-length": file.length });
    res.end(file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-127" } });
  const got = await bodyOf(response);
  assert.ok(got!.length <= 128, `${got!.length} bytes under a promise of 128`);
  assert.deepEqual(got, file.subarray(0, got!.length), "every byte sent is the byte promised at its place");
});

test("a media-server hand-over longer than the range promised stops at the promised end", async (t) => {
  const harness = await mount(new RemoteReadAhead(64), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(256);
  const sources = harness.mediaSources as unknown as {
    open(stream: StreamItem, owner: ResourceOwner, args: { method: string; range?: string }, signal?: AbortSignal): Promise<Response>;
    assertCurrent(): void;
  };
  sources.assertCurrent = () => undefined;
  sources.open = async (_stream, _owner, args) => {
    const part = partOf(file, args.range ?? "");
    // The hand-over is answered to the end of the file, past the range that was asked.
    const end = part.start >= 128 ? file.length - 1 : part.end;
    return new Response(file.subarray(part.start, end + 1), { status: 206, headers: { "content-range": `bytes ${part.start}-${end}/${file.length}` } });
  };
  const resourceId = harness.seedRemote();

  // Read off the socket itself: an HTTP client stops at the promised length and would hide the rest.
  const url = new URL(harness.base);
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname, () => {
      socket.write(`GET /api/media/${resourceId} HTTP/1.1\r\nHost: ${url.host}\r\nx-user: ada\r\nrange: bytes=0-191\r\nconnection: close\r\n\r\n`);
    });
    const parts: Buffer[] = [];
    socket.on("data", (chunk) => parts.push(Buffer.from(chunk)));
    socket.on("end", () => resolve(Buffer.concat(parts)));
    socket.on("error", reject);
  });
  const body = raw.subarray(raw.indexOf("\r\n\r\n") + 4);
  assert.deepEqual(body, file.subarray(0, 192), "the range comes back whole and stops where it was promised to");
});

test("an addon host that falls silent on a later block is marked quiet after one wait", async (t) => {
  const quiet = new Map<string, number>();
  const harness = await mount(new RemoteReadAhead(64), {
    SOURCE_HEADER_MS: 100, SOURCE_QUIET_HEADER_MS: 50,
    noteSourceQuiet: (key: string) => { quiet.set(key, Date.now()); },
    sourceIsQuiet: (key: string) => quiet.has(key),
    internalMediaRequest: () => true,
  });
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await scriptedHost(t, (req, res, index) => {
    if (index > 0) return;
    const part = partOf(file, String(req.headers.range));
    res.writeHead(206, part.headers);
    res.end(file.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-255" } });
  await bodyOf(response);
  assert.equal(quiet.size, 1, "the host is known to be quiet");
  // Near the end of the file, the second block reaches to it.
  assert.deepEqual(host.ranges, ["bytes=0-63", "bytes=64-255"], "the silent range is not waited out a second time");
});

test("an addon address that redirects to a manifest keeps the ordinary transfer", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const manifest = Buffer.from("#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n");
  const host = await scriptedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: "/index.m3u8" }); return void res.end(); }
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
    if (!range) { res.writeHead(200, { "content-type": "application/octet-stream" }); return void res.end(manifest); }
    const part = partOf(manifest, String(req.headers.range));
    res.writeHead(206, { ...part.headers, "content-type": "application/octet-stream" });
    res.end(manifest.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/go` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  assert.match(await response.text(), /\/api\/media\//, "the segment is proxied, not handed out raw");
});

test("a media-server hand-over that runs past the range is cancelled at the source once the range is sent", async (t) => {
  const harness = await mount(new RemoteReadAhead(64), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(256);
  let cancelled = false;
  const sources = harness.mediaSources as unknown as {
    open(stream: StreamItem, owner: ResourceOwner, args: { method: string; range?: string }, signal?: AbortSignal): Promise<Response>;
    assertCurrent(): void;
  };
  sources.assertCurrent = () => undefined;
  sources.open = async (_stream, _owner, args) => {
    const part = partOf(file, args.range ?? "");
    if (part.start < 128) return new Response(file.subarray(part.start, part.end + 1), { status: 206, headers: { "content-range": `bytes ${part.start}-${part.end}/${file.length}` } });
    // A source that keeps sending past the range it was asked for.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(file.subarray(128, 256))); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    return new Response(endless, { status: 206, headers: { "content-range": `bytes 128-255/${file.length}` } });
  };
  const resourceId = harness.seedRemote();

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-191" } });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(0, 192));
  await waitFor(() => cancelled);
});

test("a source that stops sending without closing the connection is asked again from the next byte", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { SOURCE_SILENT_MS: 60 });
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await scriptedHost(t, (req, res, index) => {
    const part = partOf(file, String(req.headers.range));
    res.writeHead(206, part.headers);
    if (index === 0) return void res.write(file.subarray(0, 100));
    res.end(file.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-255" }, signal: AbortSignal.timeout(3_000) });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file);
  assert.deepEqual(host.ranges, ["bytes=0-255", "bytes=100-255"]);
});

test("the wait for a source's first answer counts as waiting for the source", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await scriptedHost(t, (req, res) => { setTimeout(() => answerPart(req, res, file), 120); });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
  harness.playbackOwners.set("pb_waits", { owner: ADA, resourceId });
  harness.playback.touch = () => undefined;
  t.after(() => { harness.playbackOwners.delete("pb_waits"); sourcePace.forget("pb_waits"); });

  await (await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } })).arrayBuffer();
  assert.ok(sourcePace.read("pb_waits").sourceMs >= 110, `waited ${sourcePace.read("pb_waits").sourceMs} ms`);
});

test("the wait for a source counts while it lasts, through its silence and the pick-up", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true, SOURCE_SILENT_MS: 60, SOURCE_HEADER_MS: 5_000 });
  t.after(harness.close);
  const file = filmBytes(256);
  // Without ranges in its first answer it is read by the ordinary transfer, not in blocks.
  const host = await scriptedHost(t, (req, res, index) => {
    if (index > 1) return;
    if (index === 0) return void res.writeHead(200, { "content-type": "video/x-msvideo", "content-length": 256 }).end(file);
    res.writeHead(206, partOf(file, String(req.headers.range)).headers);
    res.write(file.subarray(0, 100));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
  harness.playbackOwners.set("pb_waits_on", { owner: ADA, resourceId });
  harness.playback.touch = () => undefined;
  t.after(() => { harness.playbackOwners.delete("pb_waits_on"); sourcePace.forget("pb_waits_on"); });

  const leave = new AbortController();
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" }, signal: leave.signal });
  void response.arrayBuffer().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(host.ranges.length, 3, "the pick-up is still waiting for its answer");
  assert.ok(sourcePace.read("pb_waits_on").sourceMs >= 350, `waited ${sourcePace.read("pb_waits_on").sourceMs} ms`);
  leave.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const after = sourcePace.read("pb_waits_on").sourceMs;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sourcePace.read("pb_waits_on").sourceMs, after, "nobody waits once the reader has left");
});

for (const where of ["addon", "media server"] as const) {
  test(`the first wait of a new conversion is its own before the start has answered (${where})`, async (t) => {
    const id = `pb_new_${where.length}`;
    const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
    t.after(harness.close);
    t.after(() => sourcePace.forget(id));
    const file = filmBytes(256);
    if (where === "addon") {
      const host = await scriptedHost(t, (req, res) => { res.writeHead(206, partOf(file, String(req.headers.range)).headers); res.flushHeaders(); });
      harness.useSource({ url: `${host.base}/film.avi` } as StreamItem);
    } else {
      const sources = harness.mediaSources as unknown as { open(...args: unknown[]): Promise<Response>; assertCurrent(): void; authorize(): Promise<void> };
      sources.assertCurrent = () => undefined;
      sources.authorize = async () => undefined;
      sources.open = () => new Promise<Response>(() => undefined);
      harness.useSource({ url: sealedRemote() } as StreamItem);
    }
    let waited = 0;
    harness.playback.start = async (stream: StreamItem, _caps: unknown, options: { onSession?: (name: string) => void }) => {
      options.onSession?.(id);
      // What FFmpeg does while the start waits for its first segments.
      await fetch(`${harness.base}${registry.path(stream)}`, { headers: { "x-user": "ada", range: "bytes=0-" }, signal: AbortSignal.timeout(250) }).catch(() => undefined);
      waited = sourcePace.read(id).sourceMs;
      return { id, url: `/api/playback/${id}/0/master.m3u8` };
    };
    const response = await api(harness.base, "/api/playback", { method: "POST", user: "ada", body: {} });
    assert.equal(response.status, 201);
    assert.ok(waited >= 200, `waited ${waited} ms`);
  });
}

test("a conversion's source that sends only its headers is given up on", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true, SOURCE_HEADER_MS: 150 });
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await scriptedHost(t, (req, res, index) => {
    if (index === 0) return void res.writeHead(200, { "content-type": "video/x-msvideo", "content-length": 256 }).end(file);
    res.writeHead(206, partOf(file, String(req.headers.range)).headers);
    res.flushHeaders();
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" }, signal: AbortSignal.timeout(3_000) });
  assert.ok(response.status >= 500, `${response.status}`);
});

test("a media server's pauses inside the film count as waiting for the source, and a slow reader does not", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const sources = harness.mediaSources as unknown as { open(...args: unknown[]): Promise<Response>; assertCurrent(): void };
  sources.assertCurrent = () => undefined;
  // No range in the answer, so the read-ahead leaves the film to the ordinary transfer.
  sources.open = async () => {
    let pieces = 0;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (++pieces > 2) controller.close(); else controller.enqueue(new Uint8Array(1024));
      },
    }, { highWaterMark: 0 }), { status: 200, headers: { "content-type": "video/x-matroska" } });
  };
  const resourceId = registry.mediaStream({ url: sealedRemote() } as StreamItem, ADA).resourceId;
  harness.playbackOwners.set("pb_remote", { owner: ADA, resourceId });
  harness.playback.touch = () => undefined;
  t.after(() => { harness.playbackOwners.delete("pb_remote"); sourcePace.forget("pb_remote"); });

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  assert.equal((await response.arrayBuffer()).byteLength, 2048);
  const { sourceMs, readerMs, bytes } = sourcePace.read("pb_remote");
  assert.ok(sourceMs >= 420, `waited ${sourceMs} ms`);
  assert.ok(readerMs < 100, `the reader took ${readerMs} ms`);
  assert.equal(bytes, 2048);
});

test("a block that sends only its headers counts as waiting for the source", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await scriptedHost(t, (req, res) => { res.writeHead(206, partOf(file, String(req.headers.range)).headers); res.flushHeaders(); });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
  harness.playbackOwners.set("pb_block", { owner: ADA, resourceId });
  harness.playback.touch = () => undefined;
  t.after(() => { harness.playbackOwners.delete("pb_block"); sourcePace.forget("pb_block"); });

  await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" }, signal: AbortSignal.timeout(250) }).catch(() => undefined);
  assert.ok(sourcePace.read("pb_block").sourceMs >= 200, `waited ${sourcePace.read("pb_block").sourceMs} ms`);
});

test("a television's open-ended read and its seek ride out a silent source", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { SOURCE_SILENT_MS: 60, sharedReads: new SharedRemoteReads({ ...SHARED_READ_LIMITS, silentMs: 60 }) });
  t.after(harness.close);
  const file = filmBytes(4 * 1024 * 1024);
  const heard = new Set<number>();
  // Every first read from a place goes silent halfway; the pick-up from the next byte runs through.
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range));
    res.writeHead(206, part.headers);
    if (heard.has(part.start) || heard.size >= 2) return void res.end(file.subarray(part.start, part.end + 1));
    heard.add(part.start);
    res.write(file.subarray(part.start, part.start + 1024 * 1024));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mkv` } as StreamItem, ADA).resourceId;
  const read = (from: number, signal: AbortSignal) => fetch(`${harness.base}/api/media/${resourceId}`, {
    headers: { "x-user": "ada", "user-agent": "okhttp/5.1.0", range: `bytes=${from}-` }, signal,
  });

  const left = new AbortController();
  const first = (await read(0, left.signal)).body!.getReader();
  await first.read();
  left.abort();
  await first.read().catch(() => undefined);
  const seek = 2 * 1024 * 1024 + 17;
  const [start, moved] = await Promise.all([0, seek].map(async (from) =>
    Buffer.from(await (await read(from, AbortSignal.timeout(5_000))).arrayBuffer())));
  assert.ok(start!.equals(file), "the film from its beginning is whole");
  assert.ok(moved!.equals(file.subarray(seek)), "so is the one from the place sought");
});

test("a player that stops reading is not taken for a silent source", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { SOURCE_SILENT_MS: 60 });
  t.after(harness.close);
  const file = filmBytes(24 * 1024 * 1024);
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range));
    res.writeHead(206, part.headers);
    res.end(file.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  const reader = response.body!.getReader();
  const parts: Uint8Array[] = [(await reader.read()).value!];
  await new Promise((resolve) => setTimeout(resolve, 400));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  assert.ok(Buffer.concat(parts).equals(file));
  assert.equal(host.ranges.length, 1, "the connection the player let stand was kept");
});

for (const [name, apart, whole] of [["far apart", 31_000, true], ["close together", 1_000, false]] as const) {
  test(`a transfer that breaks more often than it may be picked up, ${name}`, async (t) => {
    const harness = await mount();
    t.after(harness.close);
    const file = filmBytes(256);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const host = await scriptedHost(t, (req, res, index) => {
      const part = partOf(file, String(req.headers.range));
      res.writeHead(206, part.headers);
      now += apart;
      if (index >= 8) return void res.end(file.subarray(part.start, part.end + 1));
      res.write(file.subarray(part.start, part.start + 20));
      setTimeout(() => res.destroy(), 10);
    });
    const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-255" } });
    const got = await response.arrayBuffer().then((bytes) => Buffer.from(bytes), () => undefined);
    if (whole) assert.deepEqual(got, file);
    else assert.equal(got, undefined);
    assert.equal(host.ranges.length, whole ? 9 : 6);
  });
}

test("an ordinary addon transfer resumed with the wrong part of the file is cut, never spliced", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await scriptedHost(t, (_req, res, index) => {
    res.writeHead(200, { "content-type": "video/x-msvideo", "content-length": file.length });
    if (index === 0) { res.write(file.subarray(0, 100)); setTimeout(() => res.destroy(), 10); return; }
    // The resume is answered with the whole file again, from its first byte.
    res.end(file);
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada" } });
  const got = await bodyOf(response);
  assert.equal(host.ranges[1], "bytes=100-", "the transfer was picked up where it stopped");
  assert.deepEqual(got, file.subarray(0, got!.length), "every byte sent is the byte promised at its place");
});

test("a refused hand-over closes the viewer's response even when the source never settles its cancel", async (t) => {
  const harness = await mount(new RemoteReadAhead(64), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(256);
  const host = await scriptedHost(t, (req, res, index) => {
    const part = partOf(file, String(req.headers.range));
    if (index === 0) { res.writeHead(206, part.headers); res.write(file.subarray(0, 40)); setTimeout(() => res.destroy(), 10); return; }
    // The hand-over answers the wrong part and then never finishes.
    res.writeHead(200, { "content-type": "video/x-msvideo", "content-length": file.length });
    res.write(file.subarray(0, 10));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;

  const outcome = await Promise.race([
    fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-127" } }).then((response) => bodyOf(response)).then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("open"), 2_000)),
  ]);
  assert.equal(outcome, "closed");
});

test("an addon playlist keeps the ordinary transfer and is still rewritten", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const host = await addonHost(t, Buffer.from("#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n"), "application/vnd.apple.mpegurl");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
    assert.equal(response.status, 206);
    assert.match(response.headers.get("content-type") ?? "", /mpegurl/);
    const text = await response.text();
    assert.match(text, /\/api\/media\//, "the segment is proxied, not handed out as the host's address");
  }
  assert.equal(host.ranges.filter((range) => /^bytes=\d+-\d+$/.test(range)).length, 1, "the bounded read is tried once, then the source keeps the ordinary path");
});

test("a direct-play read of an addon playlist sends no block request", async (t) => {
  const remoteReadAhead = new RemoteReadAhead();
  const harness = await mount(remoteReadAhead);
  t.after(harness.close);
  const host = await addonHost(t, Buffer.from("#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n"), "application/vnd.apple.mpegurl");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  assert.equal(response.status, 206);
  assert.match(response.headers.get("content-type") ?? "", /mpegurl/);
  assert.match(await response.text(), /\/api\/media\//, "the segment is proxied, not handed out as the host's address");
  assert.deepEqual(host.ranges, ["bytes=0-"]);
  assert.equal(remoteReadAhead.size, 0);
});

test("a playlist content type is matched case-insensitively without an .m3u8 path", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const host = await addonHost(t, Buffer.from("#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n"), "application/x-mpegURL");
  const resourceId = registry.mediaStream({ url: host.url.replace("film.avi", "stream") } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  const text = await response.text();
  assert.match(text, /\/api\/media\//);
  assert.equal(text.includes(new URL(host.url).host), false);
});

test("a text playlist is detected from the first body chunk", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const host = await addonHost(t, Buffer.from("\ufeff#EXTM3U\n#EXTINF:4,\nsegment-1.ts\n"), "text/plain");
  const resourceId = registry.mediaStream({ url: host.url.replace("film.avi", "stream") } as StreamItem, ADA).resourceId;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
    const text = await response.text();
    assert.match(text, /\/api\/media\//);
    assert.equal(text.includes(new URL(host.url).host), false);
  }
  assert.equal(host.ranges.filter((range) => /^bytes=\d+-\d+$/.test(range)).length, 1, "the bounded read is tried once across both requests");
});

test("a binary body is streamed unchanged and the upstream is asked once", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = Buffer.from([0, 1, 2, 3, 4, 5, 255]);
  const host = await addonHost(t, file, "application/octet-stream");
  const resourceId = registry.mediaStream({ url: host.url.replace("film.avi", "stream") } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file);
  assert.equal(host.ranges.length, 1);
});

test("an upstream document content type is served as an opaque download", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const host = await addonHost(t, Buffer.from("<html>not media</html>"), "text/html; charset=utf-8");
  const resourceId = registry.mediaStream({ url: host.url.replace("film.avi", "stream") } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.equal(await response.text(), "<html>not media</html>");
});

test("a DASH manifest is refused whatever the case of its content type", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const host = await addonHost(t, Buffer.from("<MPD></MPD>"), "application/DASH+XML");
  const resourceId = registry.mediaStream({ url: host.url.replace("film.avi", "stream") } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada" } });
  assert.ok(response.status >= 400);
  assert.equal((await response.text()).includes("<MPD>"), false);
});

test("servedMediaType downgrades document types only", () => {
  assert.equal(servedMediaType("video/mp4"), "video/mp4");
  assert.equal(servedMediaType("text/html; charset=utf-8"), "application/octet-stream");
  assert.equal(servedMediaType("image/svg+xml"), "application/octet-stream");
  assert.equal(servedMediaType("application/rss+xml"), "application/octet-stream");
});

test("the remote media proxy maps a media-server failure to its fixed sentence", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const resourceId = harness.seedRemote();
  const sources = harness.mediaSources as unknown as { open(): Promise<Response> };
  sources.open = async () => { throw new MediaServerError("busy", "SENTINEL-INTERNAL-DETAIL", undefined, 5_000); };

  const response = await api(harness.base, `/api/media/${resourceId}`, { user: "ada" });

  assert.equal(response.status, 429, "the mapped status, not the unmodified catch's 502");
  assert.equal(response.headers.get("retry-after"), "5");
  assert.equal(await response.text(), "", "a media element would read any body as the film");
});

test("the remote media proxy leaves a stale-owner resource error as a 404", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const resourceId = harness.seedRemote();
  const sources = harness.mediaSources as unknown as { open(): Promise<Response> };
  sources.open = async () => { throw new ResourceError(404, "RESOURCE_NOT_FOUND"); };

  const response = await api(harness.base, `/api/media/${resourceId}`, { user: "ada" });

  assert.equal(response.status, 404, "the resource's own status, not the media server's 502");
  assert.equal(await response.text(), "");
});

test("the remote media proxy returns quietly when the player is already gone", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const resourceId = harness.seedRemote();
  const sources = harness.mediaSources as unknown as {
    open(stream: StreamItem, owner: ResourceOwner, args: { method: string; range?: string }, signal?: AbortSignal): Promise<Response>;
    assertCurrent(): void;
  };
  sources.assertCurrent = () => undefined;
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  sources.open = (_stream, _owner, _args, signal) => {
    reached();
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new MediaServerError("cancelled", "The media-server request was cancelled.")), { once: true });
    });
  };

  const controller = new AbortController();
  const pending = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada" }, signal: controller.signal }).catch(() => undefined);
  await waiting;
  controller.abort();
  await pending;

  sources.open = async () => new Response(new Uint8Array([1, 2, 3]), { status: 206, headers: { "content-range": "bytes 0-2/5", "content-type": "video/mp4" } });
  const after = await api(harness.base, `/api/media/${harness.seedRemote()}`, { user: "ada" });
  assert.equal(after.status, 206, "the route returned instead of throwing into the error middleware");
  await after.arrayBuffer();
});

/** Waits for a state the server reaches after the client itself has already gone. */
const waitFor = async (predicate: () => boolean) => {
  for (let attempt = 0; attempt < 400 && !predicate(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(predicate(), "the expected server state never arrived");
};

/** Records what the route mints and releases without changing the registry's own behaviour. */
const watchResources = (t: { after(fn: () => unknown): unknown }) => {
  const minted: Array<{ stream: StreamItem; resourceId: string }> = [];
  const removed: string[] = [];
  const originalMediaStream = registry.mediaStream.bind(registry);
  const originalRemove = registry.remove.bind(registry);
  registry.mediaStream = (stream: StreamItem, owner: ResourceOwner) => {
    const prepared = originalMediaStream(stream, owner);
    minted.push(prepared);
    return prepared;
  };
  registry.remove = (id: string) => { removed.push(id); return originalRemove(id); };
  t.after(() => { registry.mediaStream = originalMediaStream; registry.remove = originalRemove; });
  return { minted, removed };
};

test("a canceled inspect hands its signal to the manager and releases the prepared resource", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const { minted, removed } = watchResources(t);
  harness.useSource({ url: sealedRemote() } as StreamItem);
  const sources = harness.mediaSources as unknown as { assertCurrent(): void; authorize(): Promise<void> };
  sources.assertCurrent = () => undefined;
  sources.authorize = async () => undefined;
  let seen: AbortSignal | undefined;
  let answer!: () => void;
  harness.playback.inspectPatiently = (_stream: StreamItem, signal?: AbortSignal) => {
    seen = signal;
    return new Promise((resolve) => { answer = () => resolve(undefined); });
  };

  const controller = new AbortController();
  const request = fetch(`${harness.base}/api/inspect`, {
    method: "POST", headers: { "content-type": "application/json", "x-user": "ada" }, body: "{}", signal: controller.signal,
  }).catch(() => undefined);
  await waitFor(() => seen !== undefined);
  controller.abort();
  await request;
  await waitFor(() => seen?.aborted === true);
  answer();
  await waitFor(() => removed.length === 1);

  assert.ok(seen?.aborted, "the manager was handed the request's own signal");
  assert.equal(minted.length, 1, "the request minted one private resource");
  assert.deepEqual(removed, [minted[0].resourceId], "and released exactly that one");
  assert.equal(harness.errors.length, 0, "ordinary client cancellation does not enter error logging");
});

test("a canceled playback request stops a descriptor that raced the disconnect", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const { minted, removed } = watchResources(t);
  harness.useSource({ url: sealedRemote() } as StreamItem);
  const sources = harness.mediaSources as unknown as { assertCurrent(): void; authorize(): Promise<void> };
  sources.assertCurrent = () => undefined;
  sources.authorize = async () => undefined;
  let seen: AbortSignal | undefined;
  let answer!: () => void;
  harness.playback.start = (_stream: StreamItem, _caps: unknown, _options: unknown, signal?: AbortSignal) => {
    seen = signal;
    return new Promise((resolve) => { answer = () => resolve({ id: "pb_raced", url: "/api/playback/pb_raced/0/master.m3u8" }); });
  };

  const controller = new AbortController();
  const request = fetch(`${harness.base}/api/playback`, {
    method: "POST", headers: { "content-type": "application/json", "x-user": "ada" }, body: "{}", signal: controller.signal,
  }).catch(() => undefined);
  await waitFor(() => seen !== undefined);
  controller.abort();
  await request;
  await waitFor(() => seen?.aborted === true);
  answer();
  await waitFor(() => harness.stopped.length === 1);

  assert.ok(seen?.aborted, "the manager was handed the request's own signal");
  assert.deepEqual(harness.stopped, ["pb_raced"], "the raced session was stopped, never registered");
  assert.deepEqual(harness.stopReasons, ["failed"], "a start that lost its client is recorded as failed");
  assert.equal(harness.playbackOwners.has("pb_raced"), false, "the response closed before registration");
  assert.deepEqual(removed, [minted[0].resourceId], "the prepared resource was released");
  assert.equal(harness.errors.length, 0, "ordinary client cancellation does not enter error logging");
});

/** A host that drops the first `drops` connections the moment it reads the request, as a debrid
 *  host refusing for a while does, and serves the film after that. */
const droppingHost = async (t: { after(fn: () => void): void }, file: Buffer, drops: number) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  let connections = 0;
  const server = http.createServer((req, res) => {
    connections += 1;
    if (connections <= drops) return void req.socket.destroy();
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""))!;
    const start = Number(match[1]);
    const end = Math.min(match[2] ? Number(match[2]) : file.length - 1, file.length - 1);
    res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    res.end(file.subarray(start, end + 1));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4`, connections: () => connections };
};

test("a source that refuses the read is answered with a bare 502, not a body the player would read as the film", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const host = http.createServer((_req, res) => { res.writeHead(403, { "content-type": "text/plain" }); res.end("forbidden"); });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; host.closeAllConnections(); host.close(); });
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(host.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=1000-" } });

  assert.equal(response.status, 502);
  assert.equal(response.headers.get("content-length"), "0");
  assert.equal(await response.text(), "");
});

test("a host that drops the connection at once is asked again, even when it went quiet, and is not marked quiet for it", async (t) => {
  const marked: string[] = [];
  const harness = await mount(new RemoteReadAhead(), {
    sourceIsQuiet: () => true,
    noteSourceQuiet: (key: string) => { marked.push(key); },
  });
  t.after(harness.close);
  const file = filmBytes(256 * 1024);
  const host = await droppingHost(t, file, 2);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });

  assert.equal(response.status, 206);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file);
  assert.equal(host.connections(), 3);
  assert.deepEqual(marked, []);
});

test("a host that keeps dropping the connection is given up on after a few tries with a bare 502", async (t) => {
  const marked: string[] = [];
  const harness = await mount(new RemoteReadAhead(), { noteSourceQuiet: (key: string) => { marked.push(key); } });
  t.after(harness.close);
  const host = await droppingHost(t, filmBytes(1024), Number.POSITIVE_INFINITY);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });

  assert.equal(response.status, 502);
  assert.equal(await response.text(), "");
  assert.equal(host.connections(), 5);
  assert.deepEqual(marked, [], "a refusing host is not the silent host quiet mode is for");
});

test("a viewer who leaves during the pause after a dropped connection is not followed by another try", async (t) => {
  let resume = () => {};
  let paused = () => {};
  const pausing = new Promise<void>((resolve) => { paused = resolve; });
  const harness = await mount(new RemoteReadAhead(), {
    sleep: () => new Promise<void>((resolve) => { resume = resolve; paused(); }),
  });
  t.after(harness.close);
  const host = await droppingHost(t, filmBytes(1024), Number.POSITIVE_INFINITY);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const viewer = new AbortController();
  const closed = harness.waitForMediaClose(resourceId);

  const read = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" }, signal: viewer.signal }).catch(() => undefined);
  await pausing;
  viewer.abort();
  await closed;
  resume();
  await read;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(host.connections(), 1);
});

test("after a host refused every try, the next read waits a moment and asks once instead of another burst", async (t) => {
  const pauses: number[] = [];
  const harness = await mount(new RemoteReadAhead(), { sleep: async (ms: number) => { pauses.push(ms); } });
  t.after(harness.close);
  const host = await droppingHost(t, filmBytes(1024), Number.POSITIVE_INFINITY);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const read = () => fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=0-" } });

  assert.equal((await read()).status, 502);
  assert.equal(host.connections(), 5);
  pauses.length = 0;
  const next = await read();

  assert.equal(next.status, 502);
  assert.equal(await next.text(), "");
  assert.equal(host.connections(), 6);
  assert.deepEqual(pauses, [1_000]);
});

/** Reads `bytes=<from>-` as Safari does, takes at least `bytes`, drops the request, and returns
 *  every byte that arrived before it hung up. */
const readThenDrop = async (harness: Harness, resourceId: string, from: number, bytes: number): Promise<Buffer> => {
  const controller = new AbortController();
  const closed = harness.waitForMediaClose(resourceId);
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${from}-` }, signal: controller.signal });
  assert.equal(response.status, 206);
  const reader = response.body!.getReader();
  const parts: Buffer[] = [];
  let got = 0;
  while (got < bytes) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
    got += value.length;
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await closed;
  return Buffer.concat(parts);
};

const roomyReads = () => new SharedRemoteReads({ tail: 32 * 1024 * 1024, ahead: 4 * 1024 * 1024, joinAhead: 1024 * 1024, idleMs: 5_000, maxReads: 4, staleMs: 2_000, silentMs: 10_000, pin: 2 * 1024 * 1024, stillMs: 100, busyMs: 20_000 });

test("a player that drops its read and asks again from where it stopped is served from the same source read", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const file = filmBytes(12 * 1024 * 1024 + 77);
  const host = await addonHost(t, file);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  const first = await readThenDrop(harness, resourceId, 0, 1024 * 1024);
  const at = first.length;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${at}-` } });

  assert.equal(again.status, 206);
  assert.equal(again.headers.get("content-range"), `bytes ${at}-${file.length - 1}/${file.length}`);
  assert.equal(again.headers.get("content-length"), String(file.length - at));
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(at));
  assert.deepEqual(first, file.subarray(0, at));
  assert.deepEqual(host.ranges, ["bytes=0-"], "the second read did not go back to the host");
});

/** A host whose film is asked for by a player that leaves its first read open and unread, as Kodi
 *  does. Resolves with where the server's read of the source stopped. */
const heldFilm = async (t: TestContext, oneConnection: boolean | "strict") => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(48 * 1024 * 1024);
  const ranges: string[] = [];
  const refused: string[] = [];
  let open = 0;
  // A strict host has not noticed that a connection closed until it has turned a request away for
  // it. When the system reports the close cannot matter then: Windows may do so at once.
  let unnoticed = false;
  const host = http.createServer(async (req, res) => {
    const range = String(req.headers.range ?? "");
    for (let waited = 0; oneConnection === true && open > 0 && waited < 300; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    if (oneConnection && (open > 0 || unnoticed)) {
      if (!open) unnoticed = false;
      refused.push(range);
      return void res.writeHead(429).end();
    }
    open += 1;
    res.once("close", () => { setTimeout(() => { open -= 1; unnoticed = oneConnection === "strict"; }, 0); });
    ranges.push(range);
    const start = Number(/^bytes=(\d+)-/.exec(range)?.[1] ?? 0);
    res.writeHead(206, { "content-type": "video/mp4", etag: '"film"', "content-length": file.length - start, "content-range": `bytes ${start}-${file.length - 1}/${file.length}` });
    res.end(file.subarray(start));
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; host.closeAllConnections(); host.close(); });
  const reads = roomyReads();
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(host.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  const first = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get(`${harness.base}/api/media/${resourceId}`, { agent: false, headers: { "x-user": "ada", range: "bytes=0-" } }, resolve).on("error", reject);
  });
  first.pause();
  // The read is parked once it waits for the player and no longer moves. Linux takes what the
  // player leaves unread in steps some 40 ms apart, and a busy machine stretches them.
  const [read] = [...reads["reads"].values()].flat();
  let parked = 0;
  for (let since = Date.now(); !read!.heldBack || Date.now() - since < 500;) {
    if (read!.filled !== parked) { parked = read!.filled; since = Date.now(); }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(parked < 40 * 1024 * 1024, `parked at ${parked}`);
  const [player] = [...read!.readers];
  let stopped: { at: number; player: number } | undefined;
  const suspend = read!.suspend.bind(read);
  read!.suspend = () => {
    const letGo = suspend();
    if (letGo) stopped = { at: read!.filled, player: player!.position };
    return letGo;
  };
  /** What the source was asked for, without the one request that takes the paused read on from
   *  where it stopped. The system may take more of what the player leaves unread at any time, on
   *  Windows after longer than the wait above, and the read then rightly goes on. While the player
   *  has taken nothing more, nothing is left out. */
  const asked = () => {
    const rest = { ranges: [...ranges], refused: [...refused] };
    if (!stopped || player!.position === stopped.player) return rest;
    const resume = `bytes=${stopped.at}-`;
    const at = rest.ranges.lastIndexOf(resume);
    if (at > 0 && rest.ranges.length > 2) rest.ranges.splice(at, 1);
    rest.refused = rest.refused.filter((range) => range !== resume);
    return rest;
  };
  const get = (from: number) => fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${from}-` }, signal: AbortSignal.timeout(5_000) });
  return { file, ranges, refused, asked, first, parked, get };
};

for (const oneConnection of [false, true]) {
  const source = oneConnection ? "a source that allows one connection" : "a source";
  test(`a second read just past where a paused one stopped gets its bytes from ${source}`, { timeout: 20_000 }, async (t) => {
    const { file, asked, first, parked, get } = await heldFilm(t, oneConnection);
    const from = parked + 512 * 1024;
    const second = await get(from);
    assert.equal(second.status, 206);
    assert.ok(Buffer.from(await second.arrayBuffer()).equals(file.subarray(from)));
    assert.deepEqual(asked(), { ranges: ["bytes=0-", `bytes=${from}-`], refused: [] });
    const parts: Buffer[] = [];
    for await (const part of first) parts.push(part as Buffer);
    assert.ok(Buffer.concat(parts).equals(file), "the paused read still gets the whole film");
  });

  test(`a second read that catches up with a paused one goes on from ${source} without a gap`, { timeout: 20_000 }, async (t) => {
    const { file, ranges, asked, first, parked, get } = await heldFilm(t, oneConnection);
    const from = parked - 2 * 1024 * 1024;
    const second = await get(from);
    assert.equal(second.headers.get("content-length"), String(file.length - from));
    assert.ok(Buffer.from(await second.arrayBuffer()).equals(file.subarray(from)));
    assert.deepEqual(asked(), { ranges: ["bytes=0-", ranges[1]], refused: [] });
    assert.ok(Number(/=(\d+)-/.exec(ranges[1]!)![1]) > from, "only the rest was asked for");
    first.destroy();
  });

  test(`a paused read whose player takes more beside a second one goes on from where it stopped, from ${source}`, { timeout: 20_000 }, async (t) => {
    const { file, ranges, asked, first, parked, get } = await heldFilm(t, oneConnection);
    const from = parked - 2 * 1024 * 1024;
    const parts: Buffer[] = [];
    const whole = (async () => {
      while (ranges.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      for await (const part of first) parts.push(part as Buffer);
    })();
    const second = await get(from);
    assert.ok(Buffer.from(await second.arrayBuffer()).equals(file.subarray(from)), "the second read");
    await whole;
    assert.ok(Buffer.concat(parts).equals(file), "the paused read");
    assert.deepEqual(ranges, ["bytes=0-", ranges[1], ranges[1]], "one request for the second read, one to go on");
    assert.deepEqual(asked(), { ranges: ["bytes=0-", ranges[1]], refused: [] });
  });
}

for (const [where, past] of [["just past", 512 * 1024], ["behind", -2 * 1024 * 1024]] as const) {
  test(`a host that turns a second connection away at once serves both a paused read and one from ${where} where it stopped`, { timeout: 30_000 }, async (t) => {
    const { file, ranges, refused, first, parked, get } = await heldFilm(t, "strict");
    const from = parked + past;
    const second = await get(from);
    assert.equal(second.status, 206);
    // The paused player reads on once the second read has the only connection.
    const parts: Buffer[] = [];
    const whole = (async () => {
      while (ranges.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
      for await (const part of first) parts.push(part as Buffer);
    })();
    const rest: Buffer[] = [];
    for await (const part of second.body!) {
      rest.push(Buffer.from(part));
      if (rest.length % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(Buffer.concat(rest).equals(file.subarray(from)), "the second read");
    await whole;
    assert.ok(Buffer.concat(parts).equals(file), "the paused read");
    assert.ok(refused.length > 0, "the host did turn a connection away");
  });
}

test("a bounded probe beside the main read is answered from it, with exactly the range it asked for", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const file = filmBytes(6 * 1024 * 1024);
  const host = await addonHost(t, file);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const start = 3 * 1024 * 1024;

  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${start}-` } });
  const probe = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${start + 196_608}-${start + 262_143}` } });

  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get("content-range"), `bytes ${start + 196_608}-${start + 262_143}/${file.length}`);
  assert.equal(probe.headers.get("content-length"), "65536");
  assert.deepEqual(Buffer.from(await probe.arrayBuffer()), file.subarray(start + 196_608, start + 262_144));
  assert.deepEqual(Buffer.from(await main.arrayBuffer()), file.subarray(start));
  assert.deepEqual(host.ranges, [`bytes=${start}-`]);
});

test("a seek far from the dropped read opens the new range at once and closes the old read", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const file = filmBytes(24 * 1024 * 1024);
  const host = await addonHost(t, file);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  await readThenDrop(harness, resourceId, 0, 256 * 1024);
  const far = 20 * 1024 * 1024;
  const seek = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${far}-` } });

  assert.equal(seek.status, 206);
  assert.deepEqual(Buffer.from(await seek.arrayBuffer()), file.subarray(far));
  assert.deepEqual(host.ranges, ["bytes=0-", `bytes=${far}-`]);
  await host.closed;
});

test("a source read nobody comes back for is closed after its idle time", async (t) => {
  const reads = new SharedRemoteReads({ tail: 4 * 1024 * 1024, ahead: 1024 * 1024, joinAhead: 1024 * 1024, idleMs: 50, maxReads: 4, staleMs: 2_000, silentMs: 10_000, pin: 2 * 1024 * 1024 });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const host = await addonHost(t, filmBytes(16 * 1024 * 1024));
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  await readThenDrop(harness, resourceId, 0, 64 * 1024);
  assert.equal(reads.count, 1, "the read outlives the request that opened it");
  await reads.whenEmpty();
  assert.equal(reads.held, 0);
});

test("a stopped playback closes the source read it left behind", async (t) => {
  const reads = roomyReads();
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const host = await addonHost(t, filmBytes(16 * 1024 * 1024));
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  await readThenDrop(harness, resourceId, 0, 64 * 1024);
  assert.equal(reads.count, 1);
  reads.forget(resourceId);
  assert.equal(reads.count, 0);
  await host.closed;
});

test("with every shared slot taken, a read still goes to the source on its own", async (t) => {
  const reads = new SharedRemoteReads({ tail: 4 * 1024 * 1024, ahead: 4 * 1024 * 1024, joinAhead: 1024 * 1024, idleMs: 5_000, maxReads: 1, staleMs: 2_000, silentMs: 10_000, pin: 2 * 1024 * 1024 });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const one = filmBytes(3 * 1024 * 1024);
  const two = filmBytes(2 * 1024 * 1024 + 5);
  const hostOne = await addonHost(t, one);
  const hostTwo = await addonHost(t, two);
  const first = registry.mediaStream({ url: hostOne.url } as StreamItem, ADA).resourceId;
  const second = registry.mediaStream({ url: hostTwo.url } as StreamItem, ADA).resourceId;

  const playing = await fetch(`${harness.base}/api/media/${first}`, { headers: { "x-user": "ada", range: "bytes=0-" } });
  const other = await fetch(`${harness.base}/api/media/${second}`, { headers: { "x-user": "ada", range: "bytes=0-" } });

  assert.equal(other.status, 206);
  assert.deepEqual(Buffer.from(await other.arrayBuffer()), two);
  assert.deepEqual(Buffer.from(await playing.arrayBuffer()), one);
  assert.equal(reads.count, 1);
});

test("a probe that reaches the host first does not make the seek's main read wait behind it", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const file = filmBytes(4 * 1024 * 1024);
  const ranges: string[] = [];
  let mainArrived = () => {};
  const main = new Promise<void>((resolve) => { mainArrived = resolve; });
  // The probe is answered only once the main read has reached the host: a main read queued
  // behind the probe never gets there, and the probe answers 503 after a second instead.
  const server = http.createServer(async (req, res) => {
    const range = String(req.headers.range ?? "");
    ranges.push(range);
    const match = /^bytes=(\d+)-(\d*)$/.exec(range)!;
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : file.length - 1;
    if (match[2]) {
      const arrived = await Promise.race([main.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 1_000))]);
      if (!arrived) return void res.writeHead(503).end();
    } else mainArrived();
    res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}`, "accept-ranges": "bytes" });
    res.end(file.subarray(start, end + 1));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  const start = 2 * 1024 * 1024;

  const probe = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${start}-${start + 65_535}` } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const seek = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${start}-` } });

  const [probed, sought] = await Promise.all([probe, seek]);
  assert.equal(probed.status, 206);
  assert.deepEqual(Buffer.from(await probed.arrayBuffer()), file.subarray(start, start + 65_536));
  assert.equal(sought.status, 206);
  assert.deepEqual(Buffer.from(await sought.arrayBuffer()), file.subarray(start));
});

test("a reader that leaves while it waits for bytes does not keep the source read open", async (t) => {
  const reads = new SharedRemoteReads({ tail: 4 * 1024 * 1024, ahead: 4 * 1024 * 1024, joinAhead: 1024 * 1024, idleMs: 50, maxReads: 4, staleMs: 60_000, silentMs: 60_000, pin: 2 * 1024 * 1024 });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const file = filmBytes(2 * 1024 * 1024);
  const host = await addonHost(t, file, "video/mp4", 256 * 1024);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;

  const first = await readThenDrop(harness, resourceId, 0, 128 * 1024);
  // Joins the same read past what the host has sent so far, and waits there.
  const waiting = new AbortController();
  const joined = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${first.length}-` }, signal: waiting.signal });
  assert.equal(joined.status, 206);
  const reader = joined.body!.getReader();
  let got = 0;
  while (got < 256 * 1024 - first.length) { const { value } = await reader.read(); got += value!.length; }
  const closed = harness.waitForMediaClose(resourceId);
  waiting.abort();
  await reader.cancel().catch(() => undefined);
  await closed;

  await reads.whenEmpty();
  assert.deepEqual(host.ranges, ["bytes=0-"]);
});

const AIRPLAY = "AppleCoreMedia/1.0.0.22A3354 (iPhone; U; CPU OS 18_0 like Mac OS X; en_us)";
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";
const CHROME_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

/** Reads a range as the iPhone's Safari sent it (bounded to the end of the file), keeps at
 *  least `bytes` and drops the request, returning every byte that arrived. */
const safariReadThenDrop = async (harness: Harness, resourceId: string, from: number, to: number, bytes: number): Promise<Buffer> => {
  const controller = new AbortController();
  const closed = harness.waitForMediaClose(resourceId);
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${from}-${to}` }, signal: controller.signal });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), `bytes ${from}-${to}/${to + 1}`);
  const reader = response.body!.getReader();
  const parts: Buffer[] = [];
  let got = 0;
  while (got < bytes) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
    got += value.length;
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await closed;
  return Buffer.concat(parts);
};

test("Safari's main read bounded to the end of the file opens a shared read, and its reopen is served from it", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const file = filmBytes(12 * 1024 * 1024);
  const last = file.length - 1;
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const start = 3 * 1024 * 1024;

  const first = await safariReadThenDrop(harness, resourceId, start, last, 512 * 1024);
  const at = start + first.length;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${at}-${last}` } });

  assert.equal(again.status, 206);
  assert.equal(again.headers.get("content-range"), `bytes ${at}-${last}/${file.length}`);
  assert.equal(again.headers.get("content-length"), String(file.length - at));
  assert.deepEqual(first, file.subarray(start, at));
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(at));
  // The read starts where Safari asked; the bytes before it come beside it, once it has its answer.
  assert.deepEqual(host.ranges, [`bytes=${start}-${last}`, `bytes=0-${start - 1}`]);
});

test("Safari's 64 KiB probes on both sides of a seek are answered from the main read, one after another", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const file = filmBytes(8 * 1024 * 1024);
  const last = file.length - 1;
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  // The shape of a seek in the iPhone log: the main read, then 64 KiB blocks around it.
  const start = 4 * 1024 * 1024;
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${last}` } });
  assert.equal(main.status, 206);
  for (const probe of [start - 458_752, start + 458_752, start - 393_216, start - 131_072, start - 327_680, start + 65_536]) {
    const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${probe}-${probe + 65_535}` } });
    assert.equal(answer.status, 206);
    assert.equal(answer.headers.get("content-range"), `bytes ${probe}-${probe + 65_535}/${file.length}`);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(probe, probe + 65_536), `probe at ${probe}`);
  }
  assert.deepEqual(Buffer.from(await main.arrayBuffer()), file.subarray(start));
  assert.deepEqual(host.ranges, [`bytes=${start}-${last}`, `bytes=${start - 3 * 1024 * 1024}-${start - 1}`]);
});

/** Answers every read as a connection that is only starting up would: 64 KiB at a time, 40 ms apart. */
const slowStart = (req: http.IncomingMessage, res: http.ServerResponse, file: Buffer) => {
  const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""))!;
  const start = Number(match[1]);
  const end = Math.min(match[2] ? Number(match[2]) : file.length - 1, file.length - 1);
  res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}`, "accept-ranges": "bytes" });
  let at = start;
  const timer = setInterval(() => {
    if (res.destroyed) return void clearInterval(timer);
    const next = Math.min(at + 64 * 1024, end + 1);
    res.write(file.subarray(at, next));
    at = next;
    if (at > end) { clearInterval(timer); res.end(); }
  }, 40);
  res.once("close", () => clearInterval(timer));
};

test("Safari's first byte after a seek does not wait for the bytes before it, which still answer its probes", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(16 * MIB);
  const last = file.length - 1;
  const host = await trackedHost(t, (req, res) => slowStart(req, res, file));
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const start = 8 * MIB;
  const asked = Date.now();
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${last}` } });
  const reader = main.body!.getReader();
  const { value } = await reader.read();
  const firstByte = Date.now() - asked;
  // Through a 3 MiB lead this connection would take about two seconds.
  assert.ok(firstByte < 1_000, `first byte after ${firstByte} ms`);
  assert.deepEqual(Buffer.from(value!), file.subarray(start, start + value!.length));
  await reader.cancel();
  // The probes WebKit sends behind where it landed, as far back as the log shows them.
  for (const probe of [start - 2_621_440, start - 458_752, start - 65_536]) {
    const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${probe}-${probe + 65_535}` } });
    assert.equal(answer.status, 206);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(probe, probe + 65_536), `probe at ${probe}`);
  }
  // The read's own answer first, then the bytes before it, and nothing more from the source.
  assert.deepEqual(host.requests.map((request) => String(request.headers.range)), [`bytes=${start}-${last}`, `bytes=${start - 3 * MIB}-${start - 1}`]);
});

test("a source that refuses the bytes before Safari's read on a second connection keeps the lead inside the read", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  let open = 0;
  // The first read's last byte waits for the lead, so the lead always finds the connection taken,
  // however fast the machine sends the rest.
  let leadAsked!: () => void;
  const lead = new Promise<void>((resolve) => { leadAsked = resolve; });
  const host = await trackedHost(t, (req, res, index) => {
    if (open > 0) { leadAsked(); return void res.writeHead(429).end(); }
    open += 1;
    res.once("close", () => { open -= 1; });
    if (index > 0) return void answerPart(req, res, file, "video/mp4");
    const part = partOf(file, String(req.headers.range));
    res.writeHead(206, { "content-type": "video/mp4", "content-length": part.end - part.start + 1, "content-range": `bytes ${part.start}-${part.end}/${file.length}` });
    res.write(file.subarray(part.start, part.end));
    void Promise.race([lead, new Promise((resolve) => setTimeout(resolve, 2_000))]).then(() => res.end(file.subarray(part.end, part.end + 1)));
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const start = 8 * MIB;
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${last}` } });
  assert.equal(main.status, 206);
  assert.deepEqual(Buffer.from(await main.arrayBuffer()), file.subarray(start), "the read is whole, whatever happened beside it");
  for (let waited = 0; host.requests.length < 2 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The next read asks for its lead within the read, and at once: the refusal beside it did not
  // mark the source as one that refuses or has gone quiet.
  // Somewhere the first read does not reach, so the source is asked again.
  const next = 4 * MIB;
  const asked = Date.now();
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${next}-${last}` } });
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(next));
  assert.ok(Date.now() - asked < 800, "not held back as a refusing source");
  assert.deepEqual(host.requests.map((request) => String(request.headers.range)), [`bytes=${start}-${last}`, `bytes=${start - 3 * MIB}-${start - 1}`, `bytes=${next - 3 * MIB}-${last}`]);
});

test("a source that breaks off the bytes before Safari's read keeps the lead inside the read from then on", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const start = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    if (String(req.headers.range) !== `bytes=${start - 3 * MIB}-${start - 1}`) return answerPart(req, res, file, "video/mp4");
    // The right answer, then the connection drops half way.
    res.writeHead(206, { "content-type": "video/mp4", "content-length": 3 * MIB, "content-range": `bytes ${start - 3 * MIB}-${start - 1}/${file.length}` });
    res.write(file.subarray(start - 3 * MIB, start - 2 * MIB), () => res.destroy());
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${last}` } });
  assert.deepEqual(Buffer.from(await main.arrayBuffer()), file.subarray(start));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const next = 4 * MIB;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${next}-${last}` } });
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(next));
  assert.equal(String(host.requests.at(-1)!.headers.range), `bytes=${next - 3 * MIB}-${last}`);
});

test("a lead beside Safari's read given up for the TV's read of the same film is not taken for a source that refuses it", async (t) => {
  // From the DeepSeek review of the fourth round: the lead stopped for a direct read turned leads off for the film.
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const start = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    if (String(req.headers.range) !== `bytes=${start - 3 * MIB}-${start - 1}`) return answerPart(req, res, file, "video/mp4");
    // The lead comes slowly: its first megabyte, then nothing until it is stopped.
    res.writeHead(206, { "content-type": "video/mp4", "content-length": 3 * MIB, "content-range": `bytes ${start - 3 * MIB}-${start - 1}/${file.length}` });
    res.write(file.subarray(start - 3 * MIB, start - 2 * MIB));
  });
  // Reads nobody follows close soon, so the next seek finds none of the TV's.
  const harness = await mount(new RemoteReadAhead(), { sharedReads: new SharedRemoteReads({ tail: 32 * MIB, ahead: 4 * MIB, joinAhead: MIB, idleMs: 200, maxReads: 4, staleMs: 2_000, silentMs: 10_000, pin: 2 * MIB }) });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${last}` } });
  assert.deepEqual(Buffer.from(await main.arrayBuffer()), file.subarray(start));
  for (let waited = 0; !host.requests.some((request) => String(request.headers.range).endsWith(`-${start - 1}`)) && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 100));
  // The TV starts the same film, and stops.
  const leaving = new AbortController();
  const tv = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV }, signal: leaving.signal });
  await tv.body!.getReader().read();
  leaving.abort();
  await new Promise((resolve) => setTimeout(resolve, 800));
  const next = 16 * MIB;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${next}-${last}` } });
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(next));
  const asked = host.requests.map((request) => String(request.headers.range));
  assert.ok(asked.includes(`bytes=${next}-${last}`), `the next seek's read starts where it asked, with its lead beside it; asked ${asked.join(", ")}`);
});

test("a probe behind Safari's read does not wait long on a source that holds the second connection back", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const start = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    // The bytes before the read are never answered.
    if (String(req.headers.range) === `bytes=${start - 3 * MIB}-${start - 1}`) return;
    answerPart(req, res, file, "video/mp4");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${last}` } });
  const reader = main.body!.getReader();
  await reader.read();
  for (let waited = 0; host.requests.length < 2 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  const probe = start - 65_536;
  const asked = Date.now();
  const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${probe}-${probe + 65_535}` } });
  assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(probe, probe + 65_536));
  assert.ok(Date.now() - asked < 5_000, `answered after ${Date.now() - asked} ms`);
  await reader.cancel();
});

test("a source's address is still remembered after it turns down the bytes before Safari's read", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const start = 8 * MIB;
  let landed = 0;
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/film.mp4") return void res.writeHead(302, { location: "/landed.mp4" }).end();
    landed += 1;
    // The third read where it landed is the one beside the read.
    if (landed === 3) return void res.writeHead(429).end();
    answerPart(req, res, file, "video/mp4");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  // Its start, read first, tells where the address leads.
  const opening = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=0-${MIB - 1}` } });
  assert.deepEqual(Buffer.from(await opening.arrayBuffer()), file.subarray(0, MIB));
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${last}` } });
  assert.deepEqual(Buffer.from(await main.arrayBuffer()), file.subarray(start));
  for (let waited = 0; landed < 3 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const asks = host.requests.filter((request) => request.path === "/film.mp4").length;
  const next = 4 * MIB;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${next}-${last}` } });
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(next));
  assert.equal(host.requests.filter((request) => request.path === "/film.mp4").length, asks, "straight to where it landed");
});

test("Chrome's read is shared from exactly where it asked, with nothing read before it", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const file = filmBytes(6 * 1024 * 1024);
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const start = 2 * 1024 * 1024;
  const read = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": CHROME_MAC, range: `bytes=${start}-` } });
  assert.equal(read.status, 206);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), file.subarray(start));
  assert.deepEqual(host.ranges, [`bytes=${start}-`]);
});

test("a short bounded read never opens a shared read of its own", async (t) => {
  const reads = roomyReads();
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const file = filmBytes(4 * 1024 * 1024);
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const probe = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": CHROME_MAC, range: "bytes=1048576-1114111" } });
  assert.deepEqual(Buffer.from(await probe.arrayBuffer()), file.subarray(1_048_576, 1_114_112));
  assert.equal(reads.count, 0);
  assert.deepEqual(host.ranges, ["bytes=1048576-1114111"], "Chrome's short read is asked for exactly");
});

test("Safari's probes before its main read share one block, and the main read after them is not cut at its end", async (t) => {
  // As in the 8 s seek of the fourth iPhone run: the probes came before the main read, almost
  // 4 MiB below it, one after another, and each went to the source.
  const reads = roomyReads();
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const first = 10 * MIB;
  for (const at of [first, first + 131_072, first + 262_144, first + 65_536, first - 458_752, first + 2 * MIB]) {
    const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${at}-${at + 65_535}` } });
    assert.equal(answer.status, 206);
    assert.equal(answer.headers.get("content-range"), `bytes ${at}-${at + 65_535}/${file.length}`);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(at, at + 65_536), `probe at ${at}`);
  }
  assert.deepEqual(host.ranges, [`bytes=${first - MIB}-${first + 3 * MIB - 1}`], "one block for every probe");
  assert.equal(reads.count, 0);
  // The main read starts inside the block but runs to the end of the file: a read of its own.
  const main = first + Math.floor(3.75 * MIB);
  const whole = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${main}-${last}` } });
  assert.equal(whole.headers.get("content-range"), `bytes ${main}-${last}/${file.length}`);
  const got = Buffer.from(await whole.arrayBuffer());
  assert.equal(got.length, file.length - main);
  assert.deepEqual(got, file.subarray(main));
});

test("a player's first reads are served from the blocks the probe of the film has just read, though it reaches the film through another resource", async (t) => {
  // As at every iPhone start: the detail's probe read the head and the index at the end, and
  // three seconds later the player asked the source for the same bytes again, one after another.
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const MIB = 1024 * 1024;
  const file = filmBytes(12 * MIB);
  const last = file.length - 1;
  const host = await addonHost(t, file, "video/mp4");
  const probeId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const playerId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  assert.notEqual(probeId, playerId);
  // The probe reads the head, and the index from where its box begins, which is no 64 KiB boundary.
  const index = file.length - 700_000;
  for (const from of [0, index]) {
    const controller = new AbortController();
    const response = await fetch(`${harness.base}/api/media/${probeId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=${from}-` }, signal: controller.signal });
    assert.equal(response.status, 206);
    const got = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(got.subarray(0, 4096), file.subarray(from, from + 4096));
  }
  const asked = host.ranges.length;
  // What WebKit asks for first: two bytes, the head, and the index from the 64 KiB boundary below it.
  const aligned = index - index % 65_536;
  for (const [from, to] of [[0, 1], [0, 1445], [aligned, last], [last - 7792, last], [aligned + 40_297, last - 7793]]) {
    const answer = await fetch(`${harness.base}/api/media/${playerId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${from}-${to}` } });
    assert.equal(answer.status, 206);
    assert.equal(answer.headers.get("content-range"), `bytes ${from}-${to}/${file.length}`);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(from, to + 1), `bytes ${from}-${to}`);
  }
  assert.deepEqual(host.ranges.slice(asked), [], "the player's first reads asked the source again");
});

test("an index the probe read near the end of the file, over more than two blocks, is kept to the end for the player", async (t) => {
  // As in the iPhone log of a film whose index is at its end: the probe read 3.1 MiB of it, two
  // blocks were kept and the rest was not, and WebKit asked the source for it five times.
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB + 12_345);
  const last = file.length - 1;
  const host = await addonHost(t, file, "video/mp4");
  const probeId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const playerId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const index = file.length - 3_143_431;
  const response = await fetch(`${harness.base}/api/media/${probeId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=${index}-` } });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(index));
  const aligned = index - index % 65_536;
  // The probe's read takes its first block and then one block to the end, nothing more.
  assert.deepEqual(host.ranges, [`bytes=${aligned}-${aligned + MIB - 1}`, `bytes=${aligned + MIB}-${last}`]);
  for (const [from, to] of [[aligned, last], [aligned + 1_376_256, last], [last - 30_031, last], [last - 30_031, last]]) {
    const answer = await fetch(`${harness.base}/api/media/${playerId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${from}-${to}` } });
    assert.equal(answer.status, 206);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(from, to + 1), `bytes ${from}-${to}`);
  }
  assert.equal(host.ranges.length, 2, "the player's reads of the index asked the source nothing");
});

test("the server's look at a box header asks the source for those bytes alone", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const host = await addonHost(t, file, "video/mp4");
  const id = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  for (const from of [0, 4 * MIB + 123]) {
    const response = await fetch(`${harness.base}/api/media/${id}`, { headers: { "x-user": "ada", "x-internal": "1", "x-header-read": "1", range: `bytes=${from}-${from + 15}` } });
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(from, from + 16));
  }
  assert.deepEqual(host.ranges, ["bytes=0-15", `bytes=${4 * MIB + 123}-${4 * MIB + 138}`]);
});

test("a split MP4 is served with its first media box reaching the end, in every range that covers it", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const file = filmBytes(3 * 1024 * 1024);
  const at = 1_000_000;
  file.writeUInt32BE(5000, at); file.write("mdat", at + 4, "latin1");
  const host = await addonHost(t, file, "video/mp4");
  const stream = { url: host.url } as StreamItem;
  const patch = { offset: at, original: Buffer.from(file.subarray(at, at + 8)), bytes: Buffer.from(file.subarray(at, at + 8)), fileSize: file.length };
  patch.bytes.writeUInt32BE(file.length - at);
  mp4Patches.set(mp4SourceKey(stream), patch);
  t.after(() => mp4Patches.set(mp4SourceKey(stream), undefined));
  const id = registry.mediaStream(stream, ADA).resourceId;
  const expected = Buffer.from(file); patch.bytes.copy(expected, at);
  for (const [headers, from, to] of [
    [{ "user-agent": "okhttp/5.1.0" }, 0, file.length - 1],
    [{ "user-agent": CHROME_MAC }, at - 2, at + 9],
    [{ "x-internal": "1" }, at - 100, at + 100],
    [{ "user-agent": CHROME_MAC }, 0, at + 7],
    // A read that starts inside the header cannot check it, and gets the file's own bytes.
    [{ "user-agent": CHROME_MAC }, at + 4, at + 100],
  ] as const) {
    const response = await fetch(`${harness.base}/api/media/${id}`, { headers: { "x-user": "ada", ...headers, range: `bytes=${from}-${to}` } });
    assert.equal(response.status, 206);
    const whole = from <= at && to >= at + 7;
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), (whole ? expected : file).subarray(from, to + 1), `bytes ${from}-${to}`);
  }
  // The layout check reads the file as it is.
  const header = await fetch(`${harness.base}/api/media/${id}`, { headers: { "x-user": "ada", "x-internal": "1", "x-header-read": "1", range: `bytes=${at}-${at + 15}` } });
  assert.deepEqual(Buffer.from(await header.arrayBuffer()), file.subarray(at, at + 16));
  // Another size: another file, whose bytes are left alone.
  mp4Patches.set(mp4SourceKey(stream), { ...patch, fileSize: file.length + 1 });
  const other = await fetch(`${harness.base}/api/media/${id}`, { headers: { "x-user": "ada", "user-agent": CHROME_MAC, range: `bytes=${at}-${at + 15}` } });
  assert.deepEqual(Buffer.from(await other.arrayBuffer()), file.subarray(at, at + 16));
});

test("a media server's read far from the end still takes only two blocks", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const host = await addonHost(t, file, "video/mp4");
  const probeId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const from = 4 * MIB;
  const response = await fetch(`${harness.base}/api/media/${probeId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=${from}-` } });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.subarray(from));
  assert.deepEqual(host.ranges.slice(0, 2), [`bytes=${from}-${from + MIB - 1}`, `bytes=${from + MIB}-${from + 2 * MIB - 1}`]);
  assert.equal(host.ranges.length, 3, "the rest is one ordinary transfer");
});

const TV = "okhttp/5.1.0";

/** Reads `bytes` of an open-ended read as the TV's ExoPlayer does, then drops it. Its start, at 0,
 *  asks with no Range at all. */
const tvReadThenDrop = async (harness: Harness, resourceId: string, from: number, size: number, bytes: number, start = false): Promise<Buffer> => {
  const controller = new AbortController();
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, ...(start ? {} : { range: `bytes=${from}-` }) }, signal: controller.signal });
  if (start) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-length"), String(size));
  } else {
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), `bytes ${from}-${size - 1}/${size}`);
  }
  const reader = response.body!.getReader();
  const parts: Buffer[] = [];
  let got = 0;
  while (got < bytes) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
    got += value.length;
  }
  controller.abort();
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(parts).subarray(0, bytes);
};

test("the TV player's start, seeks and a seek near the end after the probe get the right bytes, asked where it asks", async (t) => {
  // The TV plays through ExoPlayer over OkHttp: open-ended reads, none of WebKit's shapes. Nothing
  // made for WebKit -- reads beside, kept bytes, earlier starts -- may change what it is sent.
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const MIB = 1024 * 1024;
  const file = filmBytes(30 * MIB + 4_321);
  const host = await addonHost(t, file, "video/mp4");
  const probeId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const playerId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  // The detail's probe: the head and the index near the end.
  for (const from of [0, file.length - 3 * MIB]) {
    const controller = new AbortController();
    const response = await fetch(`${harness.base}/api/media/${probeId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=${from}-` }, signal: controller.signal });
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  await new Promise((done) => setTimeout(done, 100));
  const before = host.ranges.length;
  // No start lies 3 MiB after another, so an early start folded into a read cannot pass as the TV's own.
  const froms = [0, 12 * MIB + 77, 3 * MIB + 4_099, file.length - 200_000, 20 * MIB];
  for (const from of froms) {
    const wanted = Math.min(2 * MIB, file.length - from);
    const got = await tvReadThenDrop(harness, playerId, from, file.length, wanted, from === 0);
    assert.equal(got.length, wanted, `all ${wanted} bytes from ${from}`);
    assert.deepEqual(got, file.subarray(from, from + wanted), `bytes from ${from}`);
  }
  // None of WebKit's shapes reach the source for the TV: no read started 3 MiB early, no read
  // beside ending where a TV read starts. (A shared read the TV joins may go on from where it
  // stopped: that is the TV's own read.)
  const LEAD = 3 * MIB;
  for (const range of host.ranges.slice(before)) {
    // The start asks for the whole file, as the TV did.
    if (!range) continue;
    const [, start, end] = /^bytes=(\d+)-(\d*)$/.exec(range)!;
    assert.ok(froms.includes(Number(start)) || !froms.some((from) => from > 0 && Number(start) === Math.max(0, from - LEAD)), `no early start: ${range}`);
    if (end) {
      assert.ok(!froms.some((from) => Number(end) === from - 1), `no read beside: ${range}`);
      assert.ok(Number(end) < file.length, `no end past the end: ${range}`);
    }
  }
});

test("a bounded read the blocks hold only in part is still answered whole", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const MIB = 1024 * 1024;
  const file = filmBytes(8 * MIB);
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const controller = new AbortController();
  const probe = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-" }, signal: controller.signal });
  await probe.body!.getReader().read();
  controller.abort();
  for (const [from, to] of [[0, 3 * MIB], [MIB - 10, MIB + 10], [5 * MIB, 6 * MIB]]) {
    const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${from}-${to}` } });
    assert.equal(answer.status, 206);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(from, to + 1), `bytes ${from}-${to}`);
  }
});

test("a source that leads each account to its own file is never followed to another account's file", async (t) => {
  // The same address, asked with Ada's headers, leads to Ada's file; with Bob's, to Bob's.
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const files = { ada: filmBytes(256 * 1024), bob: Buffer.from(filmBytes(256 * 1024 + 4096).subarray(4096)) };
  const host = await trackedHost(t, (req, res) => {
    if (req.url === "/go") { res.writeHead(302, { location: req.headers["x-account"] === "bob" ? "/bob.mp4" : "/ada.mp4" }); return void res.end(); }
    answerPart(req, res, req.url === "/bob.mp4" ? files.bob : files.ada, "video/mp4");
  });
  const streamOf = (account: string) => ({ url: `${host.base}/go`, behaviorHints: { proxyHeaders: { request: { "x-account": account } } } }) as unknown as StreamItem;
  const ada = registry.mediaStream(streamOf("ada"), ADA).resourceId;
  const bob = registry.mediaStream(streamOf("bob"), BOB).resourceId;
  const read = async (resourceId: string, user: string, range: string, extra: Record<string, string> = {}) => {
    const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": user, range, ...extra } });
    return Buffer.from(await answer.arrayBuffer());
  };
  assert.deepEqual(await read(ada, "ada", "bytes=0-1023", { "x-internal": "1" }), files.ada.subarray(0, 1024));
  assert.deepEqual(await read(bob, "bob", "bytes=0-1023", { "x-internal": "1" }), files.bob.subarray(0, 1024));
  // Ada's player reads what her blocks hold; Bob's then reads past them.
  assert.deepEqual(await read(ada, "ada", "bytes=0-1", { "user-agent": SAFARI }), files.ada.subarray(0, 2));
  assert.deepEqual(await read(bob, "bob", "bytes=131072-", { "user-agent": CHROME_MAC }), files.bob.subarray(131072));
  assert.deepEqual(await read(bob, "bob", "bytes=200000-", { "user-agent": SAFARI }), files.bob.subarray(200000));
});

test("a demuxer's read from a host that answers 32 KiB at most is answered whole, though its block starts lower", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(512 * 1024);
  const host = await trackedHost(t, (req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""))!;
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : file.length - 1, start + 32 * 1024 - 1, file.length - 1);
    res.writeHead(206, { "content-type": "video/x-msvideo", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    res.end(file.subarray(start, end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
  for (const [from, to] of [[60_000, 125_536], [100_000, 100_015]]) {
    const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${from}-${to}` } });
    assert.equal(answer.status, 206);
    assert.deepEqual(await bodyOf(answer), file.subarray(from, to + 1), `bytes ${from}-${to}`);
  }
  const past = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${file.length + 10}-` } });
  assert.equal(past.status, 416);
});

test("a player's read over three held blocks asks nothing, and over a block that breaks off goes on from where it stopped", async (t) => {
  const BLOCK = 64 * 1024;
  const ahead = new RemoteReadAhead(BLOCK);
  const harness = await mount(ahead);
  t.after(harness.close);
  const file = filmBytes(16 * BLOCK);
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const key = `addon:${createHash("sha256").update(JSON.stringify([host.url, {}])).digest("hex")}`;
  const from = (at: number, cut?: number, breaks?: Promise<void>): OpenRange => async (range) => {
    const [start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!.slice(1).map(Number) as [number, number];
    const bytes = file.subarray(start, Math.min(end, file.length - 1) + 1);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes.subarray(0, cut ?? bytes.length)));
        if (cut === undefined) controller.close();
        else void breaks?.then(() => controller.error(new Error("connection reset")));
      },
    });
    return new Response(body, { status: 206, headers: { "content-type": "video/mp4", "content-range": `bytes ${start}-${start + bytes.length - 1}/${file.length}` } });
  };
  for (const at of [0, BLOCK, 2 * BLOCK]) await ahead.fill(key, at, from(at));
  const asked = host.ranges.length;
  const read = async (start: number, end: number) => {
    const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${end}` } });
    assert.equal(answer.headers.get("content-range"), `bytes ${start}-${end}/${file.length}`);
    assert.deepEqual(await bodyOf(answer), file.subarray(start, end + 1), `bytes ${start}-${end}`);
  };
  await read(100, 3 * BLOCK - 100);
  assert.deepEqual(host.ranges.slice(asked), [], "the held blocks answered it");
  // The middle block of the next three is still being read, and breaks off 1000 bytes in once
  // the player's read has come.
  let breakOff = () => {};
  const broken = new Promise<void>((resolve) => { breakOff = resolve; });
  await ahead.fill(key, 8 * BLOCK, from(8 * BLOCK));
  await ahead.fill(key, 9 * BLOCK, from(9 * BLOCK, 1000, broken));
  await ahead.fill(key, 10 * BLOCK, from(10 * BLOCK));
  setTimeout(breakOff, 100);
  await read(8 * BLOCK + 10, 11 * BLOCK - 10);
  assert.deepEqual(host.ranges.slice(asked), [`bytes=${9 * BLOCK + 1000}-${11 * BLOCK - 10}`]);
});

test("a playback that stops while its block waits for the source does not ask the source again", async (t) => {
  const ahead = new RemoteReadAhead();
  const harness = await mount(ahead, { internalMediaRequest: () => true });
  t.after(harness.close);
  const file = filmBytes(4 * 1024 * 1024);
  let release = () => {};
  const asked = new Promise<void>((resolve) => { release = resolve; });
  const host = await trackedHost(t, (req, res) => {
    release();
    // Never answers: the block waits for its headers.
    res.once("close", () => undefined);
    void file;
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.avi` } as StreamItem, ADA).resourceId;
  const controller = new AbortController();
  const closed = harness.waitForMediaClose(resourceId);
  const read = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=4096-" }, signal: controller.signal }).catch(() => undefined);
  await asked;
  // What the playback teardown does: the client's response goes, then its blocks.
  controller.abort();
  await read;
  await closed;
  ahead.release(resourceId);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(host.requests.length, 1, host.requests.map((request) => String(request.headers.range)).join(", "));
});

test("a player's read over held blocks goes on from the first byte of a block gone since it came", async (t) => {
  const BLOCK = 64 * 1024;
  const ahead = new RemoteReadAhead(BLOCK);
  const harness = await mount(ahead);
  t.after(harness.close);
  const file = filmBytes(16 * BLOCK);
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const key = `addon:${createHash("sha256").update(JSON.stringify([host.url, {}])).digest("hex")}`;
  let finish = () => {};
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const gated: OpenRange = async (range) => {
    const [start] = /^bytes=(\d+)-/.exec(range)!.slice(1).map(Number) as [number];
    const bytes = file.subarray(start, start + BLOCK);
    // All but the last ten bytes, and those once the test says so.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes.subarray(0, BLOCK - 10)));
        void finished.then(() => {
          try { controller.enqueue(new Uint8Array(bytes.subarray(BLOCK - 10))); controller.close(); } catch { /* cancelled with its block */ }
        });
      },
    });
    return new Response(body, { status: 206, headers: { "content-type": "video/mp4", "content-range": `bytes ${start}-${start + BLOCK - 1}/${file.length}`, etag: "\"film\"" } });
  };
  const plain: OpenRange = async (range) => {
    const [start] = /^bytes=(\d+)-/.exec(range)!.slice(1).map(Number) as [number];
    return new Response(new Uint8Array(file.subarray(start, start + BLOCK)), { status: 206, headers: { "content-type": "video/mp4", "content-range": `bytes ${start}-${start + BLOCK - 1}/${file.length}`, etag: "\"film\"" } });
  };
  await ahead.fill(key, 4 * BLOCK, gated);
  // The next block is still being read, for nobody else, when the player's read comes.
  await ahead.take(key, 5 * BLOCK, gated, 5 * BLOCK, BLOCK, "someone");
  await ahead.fill(key, 6 * BLOCK, plain);
  const asked = host.ranges.length;
  const answer = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${4 * BLOCK + 10}-${7 * BLOCK - 10}` } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Gone before the read reaches it.
  ahead.release("someone");
  finish();
  const response = await answer;
  assert.deepEqual(await bodyOf(response), file.subarray(4 * BLOCK + 10, 7 * BLOCK - 9));
  assert.deepEqual(host.ranges.slice(asked), [`bytes=${5 * BLOCK}-${7 * BLOCK - 10}`]);
});

test("a WebKit player's first reads of the start join the read the server opened for it when the session began", async (t) => {
  // As at every iPhone start: Safari asked for two bytes and then for the start, one after the
  // other, and each waited for the source.
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(8 * 1024 * 1024);
  const last = file.length - 1;
  const host = await trackedHost(t, (req, res) => { setTimeout(() => answerPart(req, res, file, "video/mp4"), 150); });
  let counted = 0;
  const harness = await mount(new RemoteReadAhead(), {
    sharedReads: roomyReads(),
    httpSourceOf: async () => ({ url: `${host.base}/film.mp4` }) as StreamItem,
    internalMediaRequest: (req) => "token" in req.query,
    countBytes: () => { counted += 1; },
  });
  t.after(harness.close);
  const port = process.env.PORT;
  process.env.PORT = new URL(harness.base).port;
  t.after(() => { if (port === undefined) delete process.env.PORT; else process.env.PORT = port; });
  const touched: string[] = [];
  harness.playback.touch = (id: string) => { touched.push(id); };
  harness.playback.start = async (stream: StreamItem) => ({ id: "pb_direct", mode: "direct", url: registry.path(stream), offset: 0 });
  const started = await fetch(`${harness.base}/api/playback`, { method: "POST", headers: { "x-user": "ada", "user-agent": SAFARI, "content-type": "application/json" }, body: "{}" });
  assert.equal(started.status, 201);
  const { url } = await started.json() as { url: string };
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(touched, [], "the server's own read is not the player asking for the session");
  for (const [from, to] of [[0, 1], [0, last]]) {
    const answer = await fetch(`${harness.base}${url}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${from}-${to}` } });
    assert.equal(answer.headers.get("content-range"), `bytes ${from}-${to}/${file.length}`);
    assert.deepEqual(await bodyOf(answer), file.subarray(from, to + 1), `bytes ${from}-${to}`);
  }
  assert.deepEqual(host.requests.map((request) => String(request.headers.range)), ["bytes=0-"]);
  assert.equal(counted, 2, "only the player's reads are its traffic");
});

test("a player's first reads that come before the source has answered the opening read wait for it", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(2 * 1024 * 1024);
  const last = file.length - 1;
  const host = await trackedHost(t, (req, res) => { setTimeout(() => answerPart(req, res, file, "video/mp4"), 600); });
  const harness = await mount(new RemoteReadAhead(), {
    sharedReads: roomyReads(),
    httpSourceOf: async () => ({ url: `${host.base}/film.mp4` }) as StreamItem,
    internalMediaRequest: (req) => "token" in req.query,
  });
  t.after(harness.close);
  const port = process.env.PORT;
  process.env.PORT = new URL(harness.base).port;
  t.after(() => { if (port === undefined) delete process.env.PORT; else process.env.PORT = port; });
  harness.playback.touch = () => undefined;
  harness.playback.start = async (stream: StreamItem) => ({ id: "pb_pending", mode: "direct", url: registry.path(stream), offset: 0 });
  const started = await fetch(`${harness.base}/api/playback`, { method: "POST", headers: { "x-user": "ada", "user-agent": SAFARI, "content-type": "application/json" }, body: "{}" });
  const { url } = await started.json() as { url: string };
  await new Promise((resolve) => setTimeout(resolve, 100));
  const [two, start] = await Promise.all([[0, 1], [0, last]].map(async ([from, to]) => {
    const answer = await fetch(`${harness.base}${url}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${from}-${to}` } });
    return bodyOf(answer);
  }));
  assert.deepEqual(two, file.subarray(0, 2));
  assert.deepEqual(start, file);
  assert.deepEqual(host.requests.map((request) => String(request.headers.range)), ["bytes=0-"]);
});

test("an opening read the source refuses does not hold the player's own read back", { timeout: 20_000 }, async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(1024 * 1024);
  // The opening read alone asks from the start to the end; every one of its attempts is refused,
  // and so is the player's first attempt, which a source marked as refusing would not repeat.
  let playerAttempts = 0;
  const host = await trackedHost(t, (req, res) => {
    if (req.headers.range === "bytes=0-") return void req.socket.destroy();
    if ((playerAttempts += 1) === 1) return void req.socket.destroy();
    answerPart(req, res, file, "video/mp4");
  });
  const harness = await mount(new RemoteReadAhead(), {
    sharedReads: roomyReads(),
    httpSourceOf: async () => ({ url: `${host.base}/film.mp4` }) as StreamItem,
    internalMediaRequest: (req) => "token" in req.query,
  });
  t.after(harness.close);
  const port = process.env.PORT;
  process.env.PORT = new URL(harness.base).port;
  t.after(() => { if (port === undefined) delete process.env.PORT; else process.env.PORT = port; });
  harness.playback.touch = () => undefined;
  harness.playback.start = async (stream: StreamItem) => ({ id: "pb_refused", mode: "direct", url: registry.path(stream), offset: 0 });
  const started = await fetch(`${harness.base}/api/playback`, { method: "POST", headers: { "x-user": "ada", "user-agent": SAFARI, "content-type": "application/json" }, body: "{}" });
  const { url } = await started.json() as { url: string };
  while (host.requests.filter((request) => request.headers.range === "bytes=0-").length < 5) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const answer = await fetch(`${harness.base}${url}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: "bytes=0-1" } });
  assert.equal(answer.status, 206);
  assert.deepEqual(await bodyOf(answer), file.subarray(0, 2));
  assert.equal(playerAttempts, 2);
});

test("a session Chrome or a conversion plays opens no read of the start for it", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(1024 * 1024);
  const host = await trackedHost(t, (req, res) => answerPart(req, res, file, "video/mp4"));
  const harness = await mount(new RemoteReadAhead(), {
    sharedReads: roomyReads(),
    httpSourceOf: async () => ({ url: `${host.base}/film.mp4` }) as StreamItem,
    internalMediaRequest: (req) => "token" in req.query,
  });
  t.after(harness.close);
  const port = process.env.PORT;
  process.env.PORT = new URL(harness.base).port;
  t.after(() => { if (port === undefined) delete process.env.PORT; else process.env.PORT = port; });
  for (const [agent, mode] of [[CHROME_MAC, "direct"], [SAFARI, "remux"]] as const) {
    harness.playback.start = async (stream: StreamItem) => ({ id: `pb_${mode}`, mode, url: mode === "direct" ? registry.path(stream) : "/api/playback/pb/0/master.m3u8", offset: 0 });
    const started = await fetch(`${harness.base}/api/playback`, { method: "POST", headers: { "x-user": "ada", "user-agent": agent, "content-type": "application/json" }, body: "{}" });
    assert.equal(started.status, 201);
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(host.requests, []);
});

test("a source that answers past what was asked for hands the browser only its own range", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(8 * 1024 * 1024);
  const ranges: string[] = [];
  const server = http.createServer((req, res) => {
    ranges.push(String(req.headers.range ?? ""));
    // Always to the end of the file, whatever the bound.
    const start = Number(/^bytes=(\d+)-/.exec(String(req.headers.range ?? ""))?.[1] ?? 0);
    res.writeHead(206, { "content-type": "video/mp4", "content-length": file.length - start, "content-range": `bytes ${start}-${file.length - 1}/${file.length}` });
    res.end(file.subarray(start));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  const from = 5 * 1024 * 1024;
  const to = from + 2 * 1024 * 1024 - 1;
  const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${from}-${to}` } });
  assert.equal(answer.status, 206);
  assert.equal(answer.headers.get("content-range"), `bytes ${from}-${to}/${file.length}`);
  assert.equal(answer.headers.get("accept-ranges"), "bytes");
  assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(from, to + 1));
  // The bytes before the read come beside it, read from that host only as far as asked. The read
  // may have ended before that request reaches the host.
  for (let waited = 0; ranges.length < 2 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(ranges, [`bytes=${from}-${to}`, `bytes=${from - 3 * 1024 * 1024}-${from - 1}`]);
});

test("a source that answers AirPlay's earlier start with another part of the file is asked again, and its answer is passed on as it says", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(8 * 1024 * 1024);
  const ranges: string[] = [];
  const server = http.createServer((req, res) => {
    ranges.push(String(req.headers.range ?? ""));
    // It ignores where the read starts and answers from the requested byte plus 512 KiB.
    const start = Number(/^bytes=(\d+)-/.exec(String(req.headers.range ?? ""))?.[1] ?? 0) + 512 * 1024;
    res.writeHead(206, { "content-type": "video/mp4", "content-length": file.length - start, "content-range": `bytes ${start}-${file.length - 1}/${file.length}` });
    res.end(file.subarray(start));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  const from = 5 * 1024 * 1024;
  const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": AIRPLAY, range: `bytes=${from}-${file.length - 1}` } });
  const range = /^bytes (\d+)-(\d+)\//.exec(answer.headers.get("content-range") ?? "")!;
  const got = Buffer.from(await answer.arrayBuffer());
  assert.deepEqual(got, file.subarray(Number(range[1]), Number(range[2]) + 1), "the bytes are the ones the header names");
  assert.deepEqual(ranges, [`bytes=${from - 3 * 1024 * 1024}-${file.length - 1}`, `bytes=${from}-${file.length - 1}`]);
});

test("Safari's probes after its main read has raced ahead are still answered from the same source read", async (t) => {
  const reads = new SharedRemoteReads({ tail: 1024 * 1024, ahead: 4 * 1024 * 1024, joinAhead: 1024 * 1024, idleMs: 5_000, maxReads: 4, staleMs: 2_000, silentMs: 10_000, pin: 8 * 1024 * 1024 });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const file = filmBytes(16 * 1024 * 1024);
  const last = file.length - 1;
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const start = 4 * 1024 * 1024;
  // As in the iPhone log: the main read pulls megabytes at network speed, far past the tail ...
  const raced = await safariReadThenDrop(harness, resourceId, start, last, 6 * 1024 * 1024);
  assert.ok(raced.length >= 6 * 1024 * 1024);
  // ... and only then come the 64 KiB blocks around where it landed, one after another.
  for (const probe of [start - 458_752, start - 65_536, start + 65_536, start + 458_752]) {
    const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${probe}-${probe + 65_535}` } });
    assert.equal(answer.status, 206);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(probe, probe + 65_536), `probe at ${probe}`);
  }
  assert.deepEqual(host.ranges, [`bytes=${start}-${last}`, `bytes=${start - 3 * 1024 * 1024}-${start - 1}`]);
});

test("Safari's second pass over the start of a film joins the read its first pass left", async (t) => {
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const file = filmBytes(12 * 1024 * 1024);
  const last = file.length - 1;
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, 0, last, 512 * 1024);
  // The index at the far end opens a read of its own ...
  // The iPhone asked for the last 1.4 MiB, where the index sits.
  const tail = file.length - 1_482_019;
  await safariReadThenDrop(harness, resourceId, tail, last, 64 * 1024);
  // ... and the second pass starts at the beginning again.
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=0-${last}` } });
  assert.equal(again.status, 206);
  const reader = again.body!.getReader();
  const { value } = await reader.read();
  assert.deepEqual(Buffer.from(value!), file.subarray(0, value!.length));
  await reader.cancel();
  // The index read may have been served from the first read already, when it got that far.
  assert.deepEqual(host.ranges.filter((range) => range.startsWith("bytes=0-")), [`bytes=0-${last}`], "the start is asked for once");
  const index = [`bytes=${tail}-${last}`, `bytes=${tail - 3 * 1024 * 1024}-${tail - 1}`];
  assert.ok(host.ranges.every((range) => range === `bytes=0-${last}` || index.includes(range)), host.ranges.join(", "));
});

test("a main read that starts inside the kept blocks, with the rest of them gone, gets the whole range from the source", async (t) => {
  // As in the third iPhone run: the first pass had read on far past the kept blocks, and the
  // second pass's main read began inside them. It was cut where they ended, and Safari stalled.
  const reads = new SharedRemoteReads({ tail: 1024 * 1024, ahead: 4 * 1024 * 1024, joinAhead: 1024 * 1024, idleMs: 5_000, maxReads: 4, staleMs: 2_000, silentMs: 10_000, pin: 2 * 1024 * 1024 });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const file = filmBytes(16 * 1024 * 1024);
  const last = file.length - 1;
  const host = await addonHost(t, file, "video/mp4");
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, 0, last, 9 * 1024 * 1024);

  const from = 1_809_769;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${from}-${last}` } });
  assert.equal(again.status, 206);
  const got = Buffer.from(await again.arrayBuffer());
  assert.equal(got.length, file.length - from, "the whole range, not cut where the kept blocks end");
  assert.deepEqual(got, file.subarray(from));
  // A probe that ends inside the kept blocks is still answered from them.
  const probe = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: "bytes=1048576-1114111" } });
  assert.deepEqual(Buffer.from(await probe.arrayBuffer()), file.subarray(1_048_576, 1_114_112));
  // The kept bytes went out first; the source was asked only for what follows them.
  assert.deepEqual(host.ranges.slice(1), [`bytes=${2 * 1024 * 1024}-${last}`]);
});

/** Reads of a film as WebKit makes them in one seek, with a 2 MiB kept start and a short tail. */
const keptReads = () => new SharedRemoteReads({ tail: 1024 * 1024, ahead: 4 * 1024 * 1024, joinAhead: 1024 * 1024, idleMs: 5_000, maxReads: 4, staleMs: 2_000, silentMs: 10_000, pin: 2 * 1024 * 1024 });

test("WebKit's next read of a seek gets the kept bytes at once, and the source is asked only for what follows them", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    // The source takes its time with every read after the first.
    const delay = host.requests.length > 2 ? 1_500 : 0;
    setTimeout(() => answerPart(req, res, file, "video/mp4"), delay);
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: keptReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  // The first read of the seek runs on far past what it keeps, and is dropped.
  await safariReadThenDrop(harness, resourceId, seek, last, 6 * MIB);
  const ranges = () => host.requests.map((request) => String(request.headers.range)).filter((range) => !range.endsWith(`-${seek - 1}`));
  assert.deepEqual(ranges(), [`bytes=${seek}-${last}`]);
  // The next one starts a little further on, inside the kept bytes.
  const next = seek + 1_234_567;
  const asked = Date.now();
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${next}-${last}` } });
  assert.equal(again.status, 206);
  assert.equal(again.headers.get("content-range"), `bytes ${next}-${last}/${file.length}`);
  assert.equal(again.headers.get("content-length"), String(file.length - next));
  const reader = again.body!.getReader();
  const chunks: Buffer[] = [];
  const first = await reader.read();
  assert.ok(Date.now() - asked < 1_000, `first byte after ${Date.now() - asked} ms, not after the source's answer`);
  chunks.push(Buffer.from(first.value!));
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(Buffer.from(value)); }
  assert.deepEqual(Buffer.concat(chunks), file.subarray(next), "every byte, across where the kept bytes end");
  assert.deepEqual(ranges(), [`bytes=${seek}-${last}`, `bytes=${seek + 2 * MIB}-${last}`]);
});

test("WebKit's third read of a seek joins the read that took over from the kept bytes", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => answerPart(req, res, file, "video/mp4"));
  // A tail long enough that what the socket buffers past the second read is still held.
  const reads = new SharedRemoteReads({ tail: 4 * MIB, ahead: 4 * MIB, joinAhead: MIB, idleMs: 5_000, maxReads: 4, staleMs: 2_000, silentMs: 10_000, pin: 2 * MIB });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, seek, last, 10 * MIB);
  const second = seek + 1_234_567;
  const got = await safariReadThenDrop(harness, resourceId, second, last, MIB);
  assert.deepEqual(got, file.subarray(second, second + got.length));
  const third = seek + 2 * MIB + 524_288;
  const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${third}-${last}` } });
  assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(third));
  const ranges = host.requests.map((request) => String(request.headers.range)).filter((range) => !range.endsWith(`-${seek - 1}`));
  assert.deepEqual(ranges, [`bytes=${seek}-${last}`, `bytes=${seek + 2 * MIB}-${last}`], "the third read asked the source for nothing");
});

test("a read that still starts inside the kept bytes joins the read already going on after them", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => answerPart(req, res, file, "video/mp4"));
  const harness = await mount(new RemoteReadAhead(), { sharedReads: keptReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, seek, last, 6 * MIB);
  // The second read of the seek, inside the kept bytes, opens the read after them and stays.
  const second = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${seek + 524_288}-${last}` } });
  const secondReader = second.body!.getReader();
  const first = await secondReader.read();
  // The third starts inside the kept bytes too, while the second is still being read.
  const third = seek + 1_572_864;
  const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${third}-${last}` } });
  assert.equal(answer.headers.get("content-range"), `bytes ${third}-${last}/${file.length}`);
  const rest = async () => {
    const chunks = [Buffer.from(first.value!)];
    for (;;) { const { done, value } = await secondReader.read(); if (done) break; chunks.push(Buffer.from(value)); }
    return Buffer.concat(chunks);
  };
  const [secondBytes, thirdBytes] = await Promise.all([rest(), answer.arrayBuffer().then((bytes) => Buffer.from(bytes))]);
  assert.deepEqual(secondBytes, file.subarray(seek + 524_288));
  assert.deepEqual(thirdBytes, file.subarray(third));
  const ranges = host.requests.map((request) => String(request.headers.range)).filter((range) => !range.endsWith(`-${seek - 1}`));
  assert.deepEqual(ranges, [`bytes=${seek}-${last}`, `bytes=${seek + 2 * MIB}-${last}`], "the third read asked the source for nothing");
});

test("a source that caps the rest after the kept bytes is read as asked the next time", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    if (host.requests.length === 1) return answerPart(req, res, file, "video/mp4");
    // Every later answer is at most 4 MiB, honestly labelled.
    const start = Number(/^bytes=(\d+)-/.exec(String(req.headers.range))![1]);
    const end = Math.min(start + 4 * MIB - 1, last);
    res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    res.end(file.subarray(start, end + 1));
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: keptReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, seek, last, 6 * MIB);
  const next = seek + MIB;
  const cut = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${next}-${last}` } });
  await assert.rejects(cut.arrayBuffer(), "promised the whole range, it cannot end at the cap");
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${next}-${last}` } });
  assert.equal(again.status, 206);
  const range = /^bytes (\d+)-(\d+)\//.exec(again.headers.get("content-range") ?? "")!;
  assert.equal(Number(range[1]), next);
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(next, Number(range[2]) + 1), "what the head says, from where it was asked");
});

test("AirPlay's read inside what a read kept is asked of the source as before", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => answerPart(req, res, file, "video/mp4"));
  const harness = await mount(new RemoteReadAhead(), { sharedReads: keptReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, seek, last, 6 * MIB);
  const next = seek + MIB;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": AIRPLAY, range: `bytes=${next}-${last}` } });
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(next));
  assert.equal(String(host.requests.at(-1)!.headers.range), `bytes=${next - 3 * MIB}-${last}`);
});

test("a read that joined another for the rest after the kept bytes gets it all, though the other leaves before the source answers", async (t) => {
  // As in a replay of an iPhone session: two reads of the start a few ms apart, the first dropped
  // before the source had answered the read it opened for the rest; the second was cut.
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    const delay = host.requests.length > 2 ? 400 : 0;
    setTimeout(() => { if (!res.destroyed) answerPart(req, res, file, "video/mp4"); }, delay);
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: keptReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, seek, last, 6 * MIB);
  const first = new AbortController();
  const opener = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${seek + 3_384}-${last}` }, signal: first.signal });
  await opener.body!.getReader().read();
  const joined = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${seek}-${last}` } });
  first.abort();
  assert.equal(joined.status, 206);
  assert.deepEqual(Buffer.from(await joined.arrayBuffer()), file.subarray(seek), "every byte, though the read it joined went away");
  // It asked for the rest after the kept bytes itself, once the read it had joined was gone.
  const rest = `bytes=${seek + 2 * MIB}-${last}`;
  const ranges = host.requests.map((request) => String(request.headers.range));
  assert.deepEqual(ranges.slice(-2), [rest, rest], JSON.stringify(ranges));
});

test("a source that does not follow on from the kept bytes exactly cuts the read rather than ending it short", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    if (host.requests.length === 1) return answerPart(req, res, file, "video/mp4");
    // One byte off.
    const start = Number(/^bytes=(\d+)-/.exec(String(req.headers.range))![1]) + 1;
    res.writeHead(206, { "content-type": "video/mp4", "content-length": file.length - start, "content-range": `bytes ${start}-${last}/${file.length}` });
    res.end(file.subarray(start));
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: keptReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, seek, last, 6 * MIB);
  const next = seek + MIB;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${next}-${last}` } });
  assert.equal(again.status, 206);
  await assert.rejects(again.arrayBuffer(), "the response is cut, not ended as if whole");
});

test("a source that does not answer the rest after the kept bytes cuts the read", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    if (host.requests.length === 1) return answerPart(req, res, file, "video/mp4");
    res.writeHead(500).end();
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: keptReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, seek, last, 6 * MIB);
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${seek + MIB}-${last}` } });
  assert.equal(again.status, 206);
  await assert.rejects(again.arrayBuffer());
});

test("Chrome's read inside what a read kept is not started from the kept bytes", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const seek = 8 * MIB;
  const host = await trackedHost(t, (req, res) => answerPart(req, res, file, "video/mp4"));
  const harness = await mount(new RemoteReadAhead(), { sharedReads: keptReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await safariReadThenDrop(harness, resourceId, seek, last, 6 * MIB);
  const next = seek + MIB;
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": CHROME_MAC, range: `bytes=${next}-${last}` } });
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), file.subarray(next));
  assert.equal(String(host.requests.at(-1)!.headers.range), `bytes=${next}-${last}`);
});

test("a source that caps every answer is asked again for AirPlay's own range, and from then on without the earlier start", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const MIB = 1024 * 1024;
  const file = filmBytes(16 * MIB);
  const ranges: string[] = [];
  const server = http.createServer((req, res) => {
    ranges.push(String(req.headers.range ?? ""));
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""))!;
    const start = Number(match[1]);
    // At most 1 MiB per answer, whatever was asked for.
    const end = Math.min(match[2] ? Number(match[2]) : file.length - 1, start + MIB - 1, file.length - 1);
    res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    res.end(file.subarray(start, end + 1));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  const from = 10 * MIB;
  const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": AIRPLAY, range: `bytes=${from}-${file.length - 1}` } });
  assert.equal(answer.status, 206);
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(answer.headers.get("content-range") ?? "")!;
  assert.equal(Number(range[1]), from);
  const got = Buffer.from(await answer.arrayBuffer());
  assert.deepEqual(got, file.subarray(from, Number(range[2]) + 1), "the bytes it asked for, from where it asked");
  assert.deepEqual(ranges, [`bytes=${from - 3 * MIB}-${file.length - 1}`, `bytes=${from}-${file.length - 1}`]);
  const next = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": AIRPLAY, range: `bytes=${12 * MIB}-${file.length - 1}` } });
  await next.arrayBuffer();
  assert.equal(ranges.at(-1), `bytes=${12 * MIB}-${file.length - 1}`, "no earlier start for this source any more");
});

test("a seek far from a dropped read gets through to a source that allows one connection", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const MIB = 1024 * 1024;
  const file = filmBytes(48 * MIB);
  let open = 0;
  let refused = 0;
  const server = http.createServer(async (req, res) => {
    // A moment's grace for a connection that is already closing, then a refusal.
    for (let waited = 0; open > 0 && waited < 300; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    if (open > 0) { refused += 1; return void res.writeHead(429).end(); }
    open += 1;
    res.once("close", () => { open -= 1; });
    const start = Number(/^bytes=(\d+)-/.exec(String(req.headers.range ?? ""))?.[1] ?? 0);
    res.writeHead(206, { "content-type": "video/mp4", "content-length": file.length - start, "content-range": `bytes ${start}-${file.length - 1}/${file.length}` });
    res.end(file.subarray(start));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  await readThenDrop(harness, resourceId, 0, 256 * 1024);
  const far = 40 * MIB;
  const seek = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=${far}-` } });
  assert.equal(seek.status, 206);
  assert.deepEqual(Buffer.from(await seek.arrayBuffer()), file.subarray(far));
  assert.equal(refused, 0, "the dropped read let go of its connection");
});

test("the TV's first read gets through to a source that allows one connection while a probe's tail is still coming", async (t) => {
  // From the Grok and Claude reviews: the rest of a file a probe read in one (up to 8 MiB) kept
  // coming after ffprobe hung up, and held the only connection the TV's first read needed.
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const MIB = 1024 * 1024;
  const file = filmBytes(20 * MIB);
  let open = 0;
  let refused = 0;
  const server = http.createServer(async (req, res) => {
    for (let waited = 0; open > 0 && waited < 300; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    if (open > 0) { refused += 1; return void res.writeHead(429).end(); }
    open += 1;
    res.once("close", () => { open -= 1; });
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? "bytes=0-"))!;
    const start = Number(from);
    const end = to ? Math.min(Number(to), file.length - 1) : file.length - 1;
    res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    // The rest of the file a probe asks for in one comes slowly; everything else at once.
    if (to && end - start + 1 > 2 * MIB) {
      for (let at = start; at <= end && !res.destroyed; at += 64 * 1024) {
        res.write(file.subarray(at, Math.min(end + 1, at + 64 * 1024)));
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return void res.end();
    }
    res.end(file.subarray(start, end + 1));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  // ffprobe reads the index near the end, then hangs up while the rest is still coming.
  const probe = new AbortController();
  const index = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=${file.length - 6 * MIB}-` }, signal: probe.signal });
  assert.equal(index.status, 206);
  const reader = index.body!.getReader();
  for (let got = 0; got < 1.5 * MIB;) got += (await reader.read()).value!.length;
  probe.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const start = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": "okhttp/5.1.0" } });
  assert.ok([200, 206].includes(start.status), `the TV's first read was answered ${start.status}`);
  assert.deepEqual(Buffer.from(await start.arrayBuffer()), file);
  assert.equal(refused, 0, "the probe's tail let go of the connection");
});

test("the TV's first read gets through while a probe's tail it hung up on is stalled at its host", async (t) => {
  // From the fresh Claude review of the TV fixes: a reader whose client had hung up still counted
  // as one while it waited for the next chunk, so a stalled tail kept the only connection.
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const MIB = 1024 * 1024;
  const file = filmBytes(20 * MIB);
  let open = 0;
  let refused = 0;
  const server = http.createServer(async (req, res) => {
    for (let waited = 0; open > 0 && waited < 300; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    if (open > 0) { refused += 1; return void res.writeHead(429).end(); }
    open += 1;
    res.once("close", () => { open -= 1; });
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? "bytes=0-"))!;
    const start = Number(from);
    const end = to ? Math.min(Number(to), file.length - 1) : file.length - 1;
    res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    // The rest of the file a probe asks for in one sends 2 MiB and then stalls.
    if (to && end - start + 1 > 2 * MIB) return void res.write(file.subarray(start, start + 2 * MIB));
    res.end(file.subarray(start, end + 1));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  const probe = new AbortController();
  const index = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=${file.length - 6 * MIB}-` }, signal: probe.signal });
  assert.equal(index.status, 206);
  const reader = index.body!.getReader();
  // ffprobe reads everything that came, so the server waits for the host, not for ffprobe.
  for (;;) {
    const next = await Promise.race([reader.read(), new Promise<undefined>((resolve) => setTimeout(resolve, 300))]);
    if (next === undefined) break;
  }
  probe.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const start = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": "okhttp/5.1.0" } });
  assert.ok([200, 206].includes(start.status), `the TV's first read was answered ${start.status}`);
  assert.deepEqual(Buffer.from(await start.arrayBuffer()), file);
  assert.equal(refused, 0, "the stalled tail let go of the connection");
});

test("Safari leaving a read the blocks hold while one is still coming in does not spin the server", async (t) => {
  // From the fresh Claude review: a reader that stops waiting when its client hung up returned as
  // if the block were done, and the loop over blocks took the same block again, forever, in
  // microtasks: the whole server froze. Here a take() count stands in for the frozen loop.
  let takes = 0;
  class Counting extends RemoteReadAhead {
    override async take(...args: Parameters<RemoteReadAhead["take"]>) {
      takes += 1;
      if (takes > 200) throw new Error("take() looped");
      return super.take(...args);
    }
  }
  const harness = await mount(new Counting(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const file = filmBytes(8 * 1024 * 1024);
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range ?? "bytes=0-"));
    res.writeHead(206, part.headers);
    // The first block sends a little and stalls.
    if (part.start === 0) return void res.write(file.subarray(0, 100));
    res.end(file.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const probe = new AbortController();
  const index = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-65535" }, signal: probe.signal }).catch(() => undefined);
  t.after(() => probe.abort());
  await new Promise((resolve) => setTimeout(resolve, 100));
  const safari = new AbortController();
  const read = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: "bytes=200-300" }, signal: safari.signal }).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const before = takes;
  safari.abort();
  await read;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(takes - before < 5, `take() was called ${takes - before} times after Safari left`);
  void index;
});

test("the TV's first read gets through while a probe that hung up waited for a playlist's first bytes", async (t) => {
  // From the DeepSeek review: the wait for the first bytes (to tell a playlist from a film) kept a
  // reader counted after ffprobe hung up, so a stalled block kept the only connection.
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const file = filmBytes(4 * 1024 * 1024);
  let open = 0;
  let refused = 0;
  let stalled = false;
  const server = http.createServer(async (req, res) => {
    for (let waited = 0; open > 0 && waited < 300; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    if (open > 0) { refused += 1; return void res.writeHead(429).end(); }
    open += 1;
    res.once("close", () => { open -= 1; });
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? "bytes=0-"))!;
    const start = Number(from);
    const end = to ? Math.min(Number(to), file.length - 1) : file.length - 1;
    res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    // The probe's first block sends 5 bytes and stalls.
    if (!stalled && to) { stalled = true; return void res.write(file.subarray(start, start + 5)); }
    res.end(file.subarray(start, end + 1));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  const probe = new AbortController();
  const asked = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-" }, signal: probe.signal }).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 150));
  probe.abort();
  await asked;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const start = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": "okhttp/5.1.0" } });
  assert.ok([200, 206].includes(start.status), `the TV's first read was answered ${start.status}`);
  assert.deepEqual(Buffer.from(await start.arrayBuffer()), file);
  assert.equal(refused, 0, "the stalled block let go of the connection");
});

test("Safari's probe at a new place gets through to a source that allows one connection", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const MIB = 1024 * 1024;
  const file = filmBytes(48 * MIB);
  let open = 0;
  let refused = 0;
  const server = http.createServer(async (req, res) => {
    for (let waited = 0; open > 0 && waited < 300; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    if (open > 0) { refused += 1; return void res.writeHead(429).end(); }
    open += 1;
    res.once("close", () => { open -= 1; });
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""))!;
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), file.length - 1) : file.length - 1;
    res.writeHead(206, { "content-type": "video/mp4", "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${file.length}` });
    res.end(file.subarray(start, end + 1));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  // Safari's main read, dropped after a little ...
  const controller = new AbortController();
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=0-${file.length - 1}` }, signal: controller.signal });
  const reader = main.body!.getReader();
  for (let got = 0; got < 256 * 1024;) got += (await reader.read()).value!.length;
  const closed = harness.waitForMediaClose(resourceId);
  controller.abort();
  await closed;
  // ... then the first request at the new place is a probe.
  const at = 40 * MIB;
  const probe = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${at}-${at + 65_535}` } });
  assert.equal(probe.status, 206);
  assert.deepEqual(Buffer.from(await probe.arrayBuffer()), file.subarray(at, at + 65_536));
  assert.equal(refused, 0, "the dropped read let go of its connection first");
});

// ---------------------------------------------------------------------------------------------
// From the GPT Astra 6.3 review of the direct-play path: each of these failed before its fix.

/** The proxy's own choice of the source's headers a cached answer keeps (index.ts). */
const realAnswerHeaders = (upstream: Response) => Object.fromEntries(
  ["content-type", "content-length", "content-range", "accept-ranges"]
    .map((name) => [name, upstream.headers.get(name)])
    .filter((pair): pair is [string, string] => pair[1] !== null));

/** What a client really got: every byte and a clean end, or a cut transfer. */
const outcomeOf = async (response: Response): Promise<{ complete: boolean; bytes: Buffer }> => {
  const reader = response.body!.getReader();
  const parts: Buffer[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { complete: true, bytes: Buffer.concat(parts) };
      parts.push(Buffer.from(value));
    }
  } catch {
    return { complete: false, bytes: Buffer.concat(parts) };
  }
};

/** A host that allows one connection: a second one is refused with 429 unless the first closes
 *  within a moment. `serve` answers the requests it lets through. */
const oneConnectionHost = async (
  t: { after(fn: () => unknown): unknown },
  serve: (req: http.IncomingMessage, res: http.ServerResponse, index: number) => void | Promise<void>,
  graceMs = 300,
) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  const state = { open: 0, refused: 0, ranges: [] as string[] };
  const server = http.createServer(async (req, res) => {
    state.ranges.push(String(req.headers.range ?? ""));
    const index = state.ranges.length - 1;
    for (let waited = 0; state.open > 0 && waited < graceMs; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    if (state.open > 0) { state.refused += 1; return void res.writeHead(429).end(); }
    state.open += 1;
    res.once("close", () => { state.open -= 1; });
    await serve(req, res, index);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4`, state };
};

/** Answers a range of `file` with `etag`, as a host serving one version of a film does. */
const answerVersion = (req: http.IncomingMessage, res: http.ServerResponse, file: Buffer, etag: string, extra: http.OutgoingHttpHeaders = {}) => {
  const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
  if (!range) {
    res.writeHead(200, { "content-type": "video/mp4", "content-length": file.length, etag, ...extra });
    return void res.end(file);
  }
  const part = partOf(file, String(req.headers.range));
  res.writeHead(206, { ...part.headers, "content-type": "video/mp4", etag, ...extra });
  res.end(file.subarray(part.start, part.end + 1));
};

for (const change of ["a different total", "the same total but another ETag"] as const) {
  test(`the TV's seek read picked up from ${change} is cut, never spliced with another version`, async (t) => {
    const first = filmBytes(1024 * 1024);
    const other = Buffer.from(filmBytes(change === "a different total" ? 1536 * 1024 : 1024 * 1024).map((byte) => byte ^ 0x5a));
    const host = await scriptedHost(t, (req, res, index) => {
      if (index === 0) {
        const part = partOf(first, String(req.headers.range));
        res.writeHead(206, { ...part.headers, "content-type": "video/mp4", etag: "\"a\"" });
        res.write(first.subarray(part.start, part.start + 3000));
        return void setTimeout(() => res.destroy(), 50);
      }
      answerVersion(req, res, other, "\"b\"");
    });
    const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
    t.after(harness.close);
    const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=10-" } });
    assert.equal(response.status, 206);
    const { complete, bytes } = await outcomeOf(response);
    assert.equal(complete, false, "the response was cut");
    assert.deepEqual(bytes, first.subarray(10, 10 + bytes.length), "only the first version's bytes went out");
    assert.ok(host.ranges.length >= 2, "the transfer was picked up");
  });

  test(`the TV's start picked up from ${change} is cut, never spliced with another version`, async (t) => {
    const first = filmBytes(1024 * 1024);
    const other = Buffer.from(filmBytes(change === "a different total" ? 1536 * 1024 : 1024 * 1024).map((byte) => byte ^ 0x5a));
    const host = await scriptedHost(t, (req, res, index) => {
      if (index === 0) {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": first.length, etag: "\"a\"" });
        res.write(first.subarray(0, 3000));
        return void setTimeout(() => res.destroy(), 50);
      }
      answerVersion(req, res, other, "\"b\"");
    });
    const harness = await mount();
    t.after(harness.close);
    const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
    assert.equal(response.status, 200);
    const { complete, bytes } = await outcomeOf(response);
    assert.equal(complete, false, "the response was cut");
    assert.deepEqual(bytes, first.subarray(0, bytes.length), "only the first version's bytes went out");
    assert.ok(host.ranges.length >= 2, "the transfer was picked up");
  });

  test(`a demuxer's read whose block broke off and is handed on to ${change} is cut, never spliced`, async (t) => {
    const MIB = 1024 * 1024;
    const first = filmBytes(4 * MIB);
    const other = Buffer.from(filmBytes(change === "a different total" ? 6 * MIB : 4 * MIB).map((byte) => byte ^ 0x5a));
    const host = await scriptedHost(t, (req, res, index) => {
      if (index === 0) {
        const part = partOf(first, String(req.headers.range));
        res.writeHead(206, { ...part.headers, "content-type": "video/mp4", etag: "\"a\"" });
        res.write(first.subarray(part.start, part.start + 3000));
        return void setTimeout(() => res.destroy(), 50);
      }
      answerVersion(req, res, other, "\"b\"");
    });
    const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
    t.after(harness.close);
    const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-" } });
    const { complete, bytes } = await outcomeOf(response);
    assert.equal(complete, false, "the response was cut");
    assert.deepEqual(bytes, first.subarray(0, bytes.length), "only the first version's bytes went out");
  });
}

test("a player's read of bytes the probe held is not answered from another version the source now serves", async (t) => {
  const MIB = 1024 * 1024;
  const versionA = filmBytes(8 * MIB);
  const versionB = Buffer.from(versionA.map((byte) => byte ^ 0x5a));
  let serving: "a" | "b" = "a";
  const host = await scriptedHost(t, (req, res) => answerVersion(req, res, serving === "a" ? versionA : versionB, `"${serving}"`));
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const probeId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const playerId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  // The detail's probe reads the head of version A into blocks.
  const probe = await fetch(`${harness.base}/api/media/${probeId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-65535" } });
  assert.deepEqual(await bodyOf(probe), versionA.subarray(0, 65_536));
  serving = "b";
  // The player's main read is answered fresh, with version B ...
  const controller = new AbortController();
  const main = await fetch(`${harness.base}/api/media/${playerId}`, { headers: { "x-user": "ada", "user-agent": CHROME_MAC, range: "bytes=0-" }, signal: controller.signal });
  const reader = main.body!.getReader();
  const head = Buffer.from((await reader.read()).value!);
  assert.deepEqual(head, versionB.subarray(0, head.length));
  // ... so a small read of the start must be version B too.
  const small = await fetch(`${harness.base}/api/media/${playerId}`, { headers: { "x-user": "ada", "user-agent": CHROME_MAC, range: "bytes=0-1" } });
  assert.deepEqual(await bodyOf(small), versionB.subarray(0, 2));
  controller.abort();
  await reader.cancel().catch(() => undefined);
});

test("the TV's first read gets through while a probe that hung up before the source answered still waits for it", async (t) => {
  const file = filmBytes(4 * 1024 * 1024);
  let silentOnce = true;
  const host = await oneConnectionHost(t, (req, res) => {
    // The probe's block is never answered.
    if (silentOnce && req.headers.range) { silentOnce = false; return; }
    answerVersion(req, res, file, "\"a\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const probe = new AbortController();
  const asked = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-" }, signal: probe.signal }).catch(() => undefined);
  for (let waited = 0; host.state.open < 1 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  probe.abort();
  await asked;
  const start = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
  assert.equal(start.status, 200, `the TV's first read was answered ${start.status}`);
  assert.deepEqual(await bodyOf(start), file);
  assert.equal(host.state.refused, 0, "the abandoned block let go of the connection");
});

test("the TV coming back before a far seek is asked for from the source as open-ended as it asked", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const host = await scriptedHost(t, (req, res) => {
    // A host that serves open-ended ranges and turns every bounded one down.
    if (/^bytes=\d+-\d+$/.test(String(req.headers.range ?? ""))) return void res.writeHead(400).end();
    answerVersion(req, res, file, "\"a\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  await tvReadThenDrop(harness, resourceId, 100, file.length, 256 * 1024);
  await tvReadThenDrop(harness, resourceId, 16 * MIB, file.length, 256 * 1024);
  const back = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=102-" } });
  assert.equal(back.status, 206);
  const { complete, bytes } = await outcomeOf(back);
  assert.equal(complete, true, `the read back was cut after ${bytes.length} bytes; asked ${host.ranges.join(", ")}`);
  assert.deepEqual(bytes, file.subarray(102));
});

test("a host that echoes the end of a block as the file's size never ends a film early", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(8 * MIB);
  let echo = false;
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range ?? "bytes=0-"));
    const total = echo && /^bytes=\d+-\d+$/.test(String(req.headers.range)) ? part.end + 1 : file.length;
    res.writeHead(206, { ...part.headers, "content-type": "video/mp4", "content-range": `bytes ${part.start}-${part.end}/${total}` });
    res.end(file.subarray(part.start, part.end + 1));
  });
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  // The film's size is learned from an honest answer first.
  const head = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-65535" } });
  assert.equal(head.headers.get("content-range"), `bytes 0-65535/${file.length}`);
  await bodyOf(head);
  echo = true;
  const from = 2 * MIB;
  const read = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=${from}-` } });
  assert.equal(read.headers.get("content-range"), `bytes ${from}-${file.length - 1}/${file.length}`);
  assert.deepEqual(await bodyOf(read), file.subarray(from));
});

test("a host that echoes the end of the first block as the file's size is never taken at its word", async (t) => {
  const file = filmBytes(3 * 1024 * 1024);
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range ?? "bytes=0-"));
    const total = /^bytes=\d+-\d+$/.test(String(req.headers.range)) ? part.end + 1 : file.length;
    res.writeHead(206, { ...part.headers, "content-type": "video/mp4", "content-range": `bytes ${part.start}-${part.end}/${total}` });
    res.end(file.subarray(part.start, part.end + 1));
  });
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const read = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-" } });
  assert.equal(read.headers.get("content-range"), `bytes 0-${file.length - 1}/${file.length}`);
  assert.deepEqual(await bodyOf(read), file);
});

for (const order of ["after", "while"] as const) {
  test(`a read of the rest of the file ${order === "while" ? "while" : "after"} a bounded read the host echoed the end of as the file's size ${order === "while" ? "runs" : "ran"} is never ended there`, async (t) => {
    // From the third GPT Astra 6.3 review: the shared read took the echo for the end of the film.
    const MIB = 1024 * 1024;
    const file = filmBytes(8 * MIB);
    const host = await scriptedHost(t, async (req, res) => {
      const part = partOf(file, String(req.headers.range ?? "bytes=0-"));
      const total = /^bytes=\d+-\d+$/.test(String(req.headers.range)) ? part.end + 1 : file.length;
      res.writeHead(206, { ...part.headers, "content-type": "video/mp4", "content-range": `bytes ${part.start}-${part.end}/${total}` });
      // The bounded read comes slowly, so the second request finds it still running.
      if (order === "while" && total !== file.length) {
        res.write(file.subarray(part.start, part.start + MIB));
        await new Promise((resolve) => setTimeout(resolve, 300));
        return void res.end(file.subarray(part.start + MIB, part.end + 1));
      }
      res.end(file.subarray(part.start, part.end + 1));
    });
    const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
    t.after(harness.close);
    const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
    const bounded = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `bytes=0-${2 * MIB - 1}` } });
    if (order === "after") assert.deepEqual(await bodyOf(await bounded), file.subarray(0, 2 * MIB));
    else await new Promise((resolve) => setTimeout(resolve, 100));
    const rest = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: `bytes=${MIB}-` } });
    assert.equal(rest.headers.get("content-range"), `bytes ${MIB}-${file.length - 1}/${file.length}`, `asked ${host.ranges.join(", ")}`);
    const { complete, bytes } = await outcomeOf(rest);
    assert.equal(complete, true);
    assert.ok(bytes.equals(file.subarray(MIB)), `${bytes.length} bytes of the rest`);
    if (order === "while") assert.deepEqual(await bodyOf(await bounded), file.subarray(0, 2 * MIB));
  });
}

test("a host that echoes the end of a bounded read as the file's size is answered with the size already known", async (t) => {
  // From the DeepSeek review of the fourth round: the echo still went out in the head.
  const MIB = 1024 * 1024;
  const file = filmBytes(8 * MIB);
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(file, String(req.headers.range ?? "bytes=0-"));
    const total = /^bytes=\d+-\d+$/.test(String(req.headers.range)) ? part.end + 1 : file.length;
    res.writeHead(206, { ...part.headers, "content-type": "video/mp4", "content-range": `bytes ${part.start}-${part.end}/${total}` });
    res.end(file.subarray(part.start, part.end + 1));
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const ask = (range?: string) => fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, ...(range ? { range } : {}) } });
  // The TV's start tells the film's size.
  assert.deepEqual(await bodyOf(await ask()), file);
  for (const [from, to] of [[0, 1], [0, 2 * MIB - 1], [5 * MIB, 5 * MIB + 65_535]]) {
    const bounded = await ask(`bytes=${from}-${to}`);
    assert.equal(bounded.headers.get("content-range"), `bytes ${from}-${to}/${file.length}`);
    assert.deepEqual(await bodyOf(bounded), file.subarray(from, to + 1));
  }
  const rest = await ask(`bytes=${MIB}-`);
  assert.equal(rest.headers.get("content-range"), `bytes ${MIB}-${file.length - 1}/${file.length}`);
  const { complete, bytes } = await outcomeOf(rest);
  assert.equal(complete, true);
  assert.ok(bytes.equals(file.subarray(MIB)));
});

for (const path of ["a shared read", "an ordinary transfer"] as const) {
  for (const reconnect of ["another version with the echo", "the same version with the real total"] as const) {
    test(`a bounded read the host echoed the end of, picked up through ${path} from ${reconnect}, is ${reconnect.startsWith("another") ? "cut" : "whole"}`, async (t) => {
      // From the final GPT Astra 6.3 review: the echoed size kept the known ETag off the response's version.
      const MIB = 1024 * 1024;
      const a = filmBytes(8 * MIB);
      const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
      const host = await scriptedHost(t, (req, res, index) => {
        if (index === 0) return void answerVersion(req, res, a, "\"a\"");
        const part = partOf(a, String(req.headers.range));
        if (index === 1) {
          // Version A, the echo for a total, no validator; the transfer breaks off.
          res.writeHead(206, { "content-type": "video/mp4", "content-length": part.end - part.start + 1, "content-range": `bytes ${part.start}-${part.end}/${part.end + 1}` });
          res.write(a.subarray(part.start, part.start + 3000));
          return void setTimeout(() => res.destroy(), 30);
        }
        const other = reconnect.startsWith("another");
        res.writeHead(206, { "content-type": "video/mp4", "content-length": part.end - part.start + 1, etag: other ? "\"b\"" : "\"a\"",
          "content-range": `bytes ${part.start}-${part.end}/${other ? part.end + 1 : a.length}` });
        res.end((other ? b : a).subarray(part.start, part.end + 1));
      });
      const harness = await mount(new RemoteReadAhead(), {
        sharedReads: roomyReads(),
        ...(path === "an ordinary transfer" ? { internalMediaRequest: (req: http.IncomingMessage) => req.headers["x-internal"] === "1", sourceIsQuiet: () => true } : {}),
      });
      t.after(harness.close);
      const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
      assert.ok((await bodyOf(await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } })))!.equals(a));
      const [from, to] = [MIB, 3 * MIB - 1];
      const response = await fetch(`${harness.base}/api/media/${resourceId}`, {
        headers: { "x-user": "ada", "user-agent": TV, range: `bytes=${from}-${to}`, ...(path === "an ordinary transfer" ? { "x-internal": "1" } : {}) },
      });
      const { complete, bytes } = await outcomeOf(response);
      if (reconnect.startsWith("another")) {
        assert.equal(complete, false, `cut rather than spliced; asked ${host.ranges.join(", ")}`);
        assert.ok(bytes.equals(a.subarray(from, from + bytes.length)), `${bytes.length} bytes: only version A's`);
      } else {
        assert.equal(complete, true, `picked up; asked ${host.ranges.join(", ")}`);
        assert.ok(bytes.equals(a.subarray(from, to + 1)));
      }
    });
  }
}

test("a conversion's read right after a dropped direct read gets through to a source that allows one connection", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(20 * MIB);
  const host = await oneConnectionHost(t, (req, res) => answerVersion(req, res, file, "\"a\""));
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  await tvReadThenDrop(harness, resourceId, 5 * MIB, file.length, 256 * 1024);
  const conversion = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-" } });
  assert.equal(conversion.status, 206, `the conversion's read was answered ${conversion.status}`);
  assert.deepEqual(await bodyOf(conversion), file);
});

test("a player's read that joined an opening read whose body never comes goes to the source on its own", { timeout: 20_000 }, async (t) => {
  const file = filmBytes(2 * 1024 * 1024);
  const host = await trackedHost(t, (req, res, index) => {
    // The opening read gets its headers and then nothing.
    if (index === 0) { res.writeHead(206, partOf(file, String(req.headers.range)).headers); res.flushHeaders(); return; }
    answerPart(req, res, file, "video/mp4");
  });
  const reads = new SharedRemoteReads({ ...roomyReads().limits, silentMs: 500, staleMs: 300 });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads, internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const opening = new AbortController();
  void fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", "x-opening-read": "1", "user-agent": SAFARI, range: "bytes=0-" }, signal: opening.signal }).catch(() => undefined);
  t.after(() => opening.abort());
  for (let waited = 0; host.requests.length < 1 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const asked = Date.now();
  const two = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: "bytes=0-1" } });
  assert.deepEqual(await bodyOf(two), file.subarray(0, 2));
  assert.ok(Date.now() - asked < 5_000, `answered after ${Date.now() - asked} ms`);
});

test("a probe behind Safari's read does not wait long on bytes before it that stall after their first byte", async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(24 * MIB);
  const last = file.length - 1;
  const start = 8 * MIB;
  const host = await trackedHost(t, (req, res) => {
    // The bytes before the read send one byte and stall.
    if (String(req.headers.range) === `bytes=${start - 3 * MIB}-${start - 1}`) {
      res.writeHead(206, partOf(file, String(req.headers.range)).headers);
      return void res.write(file.subarray(start - 3 * MIB, start - 3 * MIB + 1));
    }
    answerPart(req, res, file, "video/mp4");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const main = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${start}-${last}` } });
  const reader = main.body!.getReader();
  await reader.read();
  for (let waited = 0; host.requests.length < 2 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const probe = start - 65_536;
  const asked = Date.now();
  const answer = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: `bytes=${probe}-${probe + 65_535}` } });
  assert.deepEqual(Buffer.from(await answer.arrayBuffer()), file.subarray(probe, probe + 65_536));
  assert.ok(Date.now() - asked < 5_000, `answered after ${Date.now() - asked} ms`);
  await reader.cancel();
});

test("the TV's start picked up at once from a host that answers the right byte but stops short is asked again after the old wait", async (t) => {
  const file = filmBytes(1024 * 1024);
  const host = await scriptedHost(t, (req, res, index) => {
    if (index === 0) {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": file.length });
      res.write(file.subarray(0, 3000));
      return void setTimeout(() => res.destroy(), 50);
    }
    if (index === 1) {
      // Busy: the right first byte, but only a little of what was asked for.
      const start = Number(/^bytes=(\d+)-/.exec(String(req.headers.range))![1]);
      res.writeHead(206, { "content-type": "video/mp4", "content-length": 10, "content-range": `bytes ${start}-${start + 9}/${file.length}` });
      return void res.end(file.subarray(start, start + 10));
    }
    answerPart(req, res, file, "video/mp4");
  });
  const harness = await mount();
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
  const { complete, bytes } = await outcomeOf(response);
  assert.equal(complete, true, `cut after ${bytes.length} bytes; asked ${host.ranges.join(", ")}`);
  assert.deepEqual(bytes, file);
});

test("the TV starting again after it dropped its first read gets the whole film, the cached start and the rest", async (t) => {
  const file = filmBytes(2 * 1024 * 1024);
  const host = await scriptedHost(t, (req, res, index) => {
    // The first read sends the start and then waits, as a TV that drops it finds it.
    if (index === 0) {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": file.length, etag: "\"a\"" });
      return void res.write(file.subarray(0, 64 * 1024));
    }
    answerVersion(req, res, file, "\"a\"");
  });
  const rangeCache = new RangeCache();
  const harness = await mount(new RemoteReadAhead(), { answerHeaders: realAnswerHeaders, rangeCache });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const controller = new AbortController();
  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV }, signal: controller.signal });
  assert.equal(first.status, 200);
  const reader = first.body!.getReader();
  for (let got = 0; got < 64 * 1024;) got += (await reader.read()).value!.length;
  controller.abort();
  await reader.cancel().catch(() => undefined);
  // What it read before it left is kept once the transfer has noticed.
  await waitFor(() => rangeCache.size > 0);
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
  assert.equal(again.status, 200);
  const { complete, bytes } = await outcomeOf(again);
  assert.equal(complete, true, `cut after ${bytes.length} bytes; asked ${host.ranges.join(", ")}`);
  assert.deepEqual(bytes, file);
  assert.deepEqual(host.ranges, ["", "bytes=65536-"], "the cached start was used");
});

test("a read over blocks that hand back nothing past where it stands ends instead of spinning the server", async (t) => {
  let takes = 0;
  let counting = false;
  class Stuck extends RemoteReadAhead {
    override async take(...args: Parameters<RemoteReadAhead["take"]>) {
      if (!counting) return super.take(...args);
      takes += 1;
      if (takes > 200) throw new Error("take() looped");
      const [key] = args;
      // Every block after the first comes back as the first one: nothing past where the read stands.
      return super.take(key, 0, args[2]);
    }
  }
  const MIB = 1024 * 1024;
  const harness = await mount(new Stuck(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const file = filmBytes(4 * MIB);
  const host = await scriptedHost(t, (req, res) => answerVersion(req, res, file, "\"a\""));
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  // A demuxer reads the first two blocks.
  const probe = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=0-${2 * MIB - 1}` } });
  assert.deepEqual(await bodyOf(probe), file.subarray(0, 2 * MIB));
  counting = true;
  // A player's read the blocks hold takes every block it needs, with no limit on how many.
  const read = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": CHROME_MAC, range: `bytes=0-${2 * MIB - 1}` } });
  const { bytes } = await outcomeOf(read);
  assert.deepEqual(bytes, file.subarray(0, bytes.length));
  assert.ok(takes < 5, `take() was called ${takes} times`);
});

test("blocks of a host that sends no validator serve only the playback that read them", async (t) => {
  // Nothing vouches that another session of the link reads the same file: its first reads ask the
  // source themselves, as on main.
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const file = filmBytes(4 * 1024 * 1024);
  const host = await scriptedHost(t, (req, res) => answerPart(req, res, file, "video/mp4"));
  const probeId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const playerId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const probe = await fetch(`${harness.base}/api/media/${probeId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-65535" } });
  assert.deepEqual(await bodyOf(probe), file.subarray(0, 65_536));
  const asked = host.ranges.length;
  const again = await fetch(`${harness.base}/api/media/${probeId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=100-199" } });
  assert.deepEqual(await bodyOf(again), file.subarray(100, 200));
  assert.equal(host.ranges.length, asked, "the probe's own blocks answer it");
  const player = await fetch(`${harness.base}/api/media/${playerId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: "bytes=0-1" } });
  assert.deepEqual(await bodyOf(player), file.subarray(0, 2));
  assert.ok(host.ranges.length > asked, "the player's read went to the source");
});

test("a conversion that starts after the player's direct read dropped gets the source that allows one connection, even one that turns it away in silence", { timeout: 20_000 }, async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(20 * MIB);
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  let open = 0;
  const server = http.createServer(async (req, res) => {
    for (let waited = 0; open > 0 && waited < 300; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    // A second connection is taken and never answered.
    if (open > 0) return;
    open += 1;
    res.once("close", () => { open -= 1; });
    answerVersion(req, res, file, "\"a\"");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; server.closeAllConnections(); server.close(); });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), internalMediaRequest: (req) => req.headers["x-internal"] === "1", SOURCE_HEADER_MS: 3_000 });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/film.mp4` } as StreamItem, ADA).resourceId;
  harness.playbackOwners.set("pb_conversion", { owner: ADA, resourceId });
  harness.playback.touch = () => undefined;
  t.after(() => harness.playbackOwners.delete("pb_conversion"));
  await tvReadThenDrop(harness, resourceId, 5 * MIB, file.length, 256 * 1024);
  let read: { status: number; bytes: Buffer } | undefined;
  // The conversion's FFmpeg reads the film as soon as it starts.
  harness.playback.escalate = async () => {
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-" } });
    read = { status: response.status, bytes: (await bodyOf(response))! };
    return { id: "pb_conversion", url: "u" };
  };
  const escalated = await fetch(`${harness.base}/api/playback/pb_conversion/escalate`, { method: "POST", headers: { "x-user": "ada", "content-type": "application/json" }, body: "{\"time\":0}" });
  assert.equal(escalated.status, 200);
  assert.equal(read?.status, 206, `the conversion's read was answered ${read?.status}`);
  assert.deepEqual(read?.bytes, file);
});

test("a player's read that joined an opening read stalled inside the playlist signature goes to the source on its own", { timeout: 20_000 }, async (t) => {
  const file = Buffer.concat([Buffer.from("#EXTM3U\n"), filmBytes(64 * 1024)]);
  const host = await trackedHost(t, (req, res, index) => {
    // The opening read gets its headers and the first three bytes of the signature, then nothing.
    if (index === 0) { res.writeHead(206, partOf(file, String(req.headers.range)).headers); return void res.write(file.subarray(0, 3)); }
    answerPart(req, res, file, "video/mp4");
  });
  const reads = new SharedRemoteReads({ ...roomyReads().limits, silentMs: 500, staleMs: 300 });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: reads, internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const opening = new AbortController();
  void fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", "x-opening-read": "1", "user-agent": SAFARI, range: "bytes=0-" }, signal: opening.signal }).catch(() => undefined);
  t.after(() => opening.abort());
  for (let waited = 0; host.requests.length < 1 && waited < 2_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const asked = Date.now();
  const two = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": SAFARI, range: "bytes=0-1" } });
  assert.equal(two.status, 206);
  assert.ok(Date.now() - asked < 5_000, `answered after ${Date.now() - asked} ms`);
});

test("a block without a validator between blocks of two versions does not bridge them in one response", async (t) => {
  const MIB = 1024 * 1024;
  const versionA = filmBytes(4 * MIB);
  const versionB = Buffer.from(versionA.map((byte) => byte ^ 0x5a));
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  // Block 0 carries version A's ETag, block 1 none, block 2 version B's.
  const host = await scriptedHost(t, (req, res) => {
    const part = partOf(versionA, String(req.headers.range));
    const block = Math.floor(part.start / MIB);
    const body = block >= 2 ? versionB : versionA;
    const headers: http.OutgoingHttpHeaders = { ...part.headers, "content-type": "video/mp4" };
    if (block === 0) headers.etag = "\"a\"";
    if (block >= 2) headers.etag = "\"b\"";
    res.writeHead(206, headers);
    res.end(body.subarray(part.start, part.end + 1));
  });
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  // The demuxer reads the first two blocks, then a player's read over all three asks for the third.
  // The block without a validator cannot show it is version A: even the demuxer's own read is cut there.
  const probe = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=0-${2 * MIB - 1}` } });
  const first = await outcomeOf(probe);
  assert.equal(first.complete, false, "the demuxer's read was cut");
  assert.deepEqual(first.bytes, versionA.subarray(0, MIB), "it got version A's first block and nothing after it");
  const read = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: `bytes=${MIB}-` } });
  const { complete, bytes } = await outcomeOf(read);
  assert.equal(complete, false, "the response was cut");
  assert.deepEqual(bytes, versionA.subarray(MIB, MIB + bytes.length), "only version A's bytes went out");
});

test("a source's 206 without a length that ends short is picked up, not taken as the end", async (t) => {
  const file = filmBytes(1024 * 1024);
  const host = await scriptedHost(t, (req, res, index) => {
    const part = partOf(file, String(req.headers.range));
    // Chunked, with no Content-Length; the first answer ends after 3000 bytes.
    res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${part.start}-${part.end}/${file.length}`, etag: "\"a\"" });
    res.end(file.subarray(part.start, index === 0 ? part.start + 3000 : part.end + 1));
  });
  // A conversion's read of a host gone quiet takes the ordinary transfer, not blocks.
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1", sourceIsQuiet: () => true });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=10-200000" } });
  const { complete, bytes } = await outcomeOf(response);
  assert.equal(complete, true, `cut after ${bytes.length} bytes`);
  assert.deepEqual(bytes, file.subarray(10, 200_001));
  assert.ok(host.ranges.length >= 2, `the short answer was picked up; asked ${host.ranges.join(", ")}`);
});

for (const where of ["start", "seek"] as const) {
  test(`the TV's ${where} picked up twice keeps to the version the first pick-up showed`, async (t) => {
    const MIB = 1024 * 1024;
    const a = filmBytes(MIB);
    const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
    const c = Buffer.from(a.map((byte) => byte ^ 0x33));
    // The first answer carries no validator, the first pick-up version B's, the second version C's.
    const host = await scriptedHost(t, (req, res, index) => {
      const file = [a, b, c][Math.min(index, 2)]!;
      const headers: http.OutgoingHttpHeaders = { "content-type": "video/mp4" };
      if (index === 1) headers.etag = "\"b\"";
      if (index >= 2) headers.etag = "\"c\"";
      if (!req.headers.range) {
        res.writeHead(200, { ...headers, "content-length": file.length });
        res.write(file.subarray(0, 3000));
        return void setTimeout(() => res.destroy(), 50);
      }
      const part = partOf(file, String(req.headers.range));
      res.writeHead(206, { ...part.headers, ...headers });
      if (index >= 2) return void res.end(file.subarray(part.start, part.end + 1));
      res.write(file.subarray(part.start, part.start + 3000));
      setTimeout(() => res.destroy(), 50);
    });
    const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
    t.after(harness.close);
    const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, ...(where === "seek" ? { range: "bytes=10-" } : {}) } });
    const { complete, bytes } = await outcomeOf(response);
    assert.equal(complete, false, "the response was cut");
    assert.ok(host.ranges.length >= 3, `picked up twice; asked ${host.ranges.join(", ")}`);
    const from = where === "seek" ? 10 : 0;
    assert.ok(bytes.length <= 6000, `${bytes.length} bytes went out: version C's were spliced on`);
    assert.deepEqual(bytes.subarray(3000), b.subarray(from + 3000, from + bytes.length), "after the first pick-up only version B's bytes");
  });
}

for (const before of ["a version was recorded", "no version was recorded yet"] as const) {
  test(`an answer that names another version than one recorded while it waited is asked again, when ${before}`, async (t) => {
    const a = filmBytes(1024 * 1024);
    const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
    const known = before === "a version was recorded";
    const host = await scriptedHost(t, async (req, res, index) => {
      // The slow one is the second request when a version was recorded first, else the first.
      if (index === (known ? 1 : 0)) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return void answerVersion(req, res, a, "\"a\"");
      }
      answerVersion(req, res, known && index === 0 ? a : b, known && index === 0 ? "\"a\"" : "\"b\"");
    });
    const readAhead = new RemoteReadAhead();
    const harness = await mount(readAhead, { sharedReads: roomyReads() });
    t.after(harness.close);
    const url = `${host.base}/film.mp4`;
    const resourceId = registry.mediaStream({ url } as StreamItem, ADA).resourceId;
    if (known) {
      const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=0-99" } });
      assert.deepEqual(await bodyOf(first), a.subarray(0, 100));
    }
    const slow = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const fresh = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
    assert.deepEqual(await bodyOf(fresh), b);
    const late = await slow;
    assert.equal(late.status, 200, `answered ${late.status}`);
    const { complete, bytes } = await outcomeOf(late);
    assert.equal(complete, true);
    assert.deepEqual(bytes, b, "the version the source serves now, asked again");
    const key = `addon:${createHash("sha256").update(JSON.stringify([url, {}])).digest("hex")}`;
    assert.equal(readAhead.identityOf(key)?.etag, "\"b\"", "the late answer did not bring its version back");
  });
}

test("an answer that names another version than the first validator recorded while it waited is asked again, when only the size was known", async (t) => {
  // The same size in both versions: only the ETag the fresh answer adds to the record tells them apart.
  const a = filmBytes(1024 * 1024);
  const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
  const host = await scriptedHost(t, async (req, res, index) => {
    if (index === 0) return void answerVersion(req, res, a, "");
    if (index === 1) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return void answerVersion(req, res, a, "\"a\"");
    }
    answerVersion(req, res, b, "\"b\"");
  });
  const readAhead = new RemoteReadAhead();
  const harness = await mount(readAhead, { sharedReads: roomyReads() });
  t.after(harness.close);
  const url = `${host.base}/film.mp4`;
  const resourceId = registry.mediaStream({ url } as StreamItem, ADA).resourceId;
  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=0-99" } });
  assert.deepEqual(await bodyOf(first), a.subarray(0, 100));
  const key = `addon:${createHash("sha256").update(JSON.stringify([url, {}])).digest("hex")}`;
  assert.deepEqual(readAhead.identityOf(key), { size: a.length }, "only the size was recorded");
  const slow = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const fresh = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
  assert.deepEqual(await bodyOf(fresh), b);
  const late = await slow;
  assert.equal(late.status, 200, `answered ${late.status}`);
  const { complete, bytes } = await outcomeOf(late);
  assert.equal(complete, true);
  assert.ok(bytes.equals(b), "the version the source serves now, asked again");
  assert.equal(readAhead.identityOf(key)?.etag, "\"b\"", "the late answer did not bring its version back");
});

for (const unit of ["bytes", "Bytes"] as const) {
test(`a read of the last bytes (${unit}=-N) that breaks off is picked up from where those bytes start, and kept as they are`, async (t) => {
  const file = filmBytes(256 * 1024);
  const host = await scriptedHost(t, (req, res, index) => {
    if (index === 0) {
      // The last 64 KiB, and the transfer breaks off after a few of them.
      const start = file.length - 65536;
      res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${start}-${file.length - 1}/${file.length}`, "content-length": 65536, etag: "\"a\"" });
      res.write(file.subarray(start, start + 3000));
      return void setTimeout(() => res.destroy(), 30);
    }
    answerVersion(req, res, file, "\"a\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), answerHeaders: realAnswerHeaders });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `${unit}=-65536` } });
  assert.equal(response.status, 206);
  const { complete, bytes } = await outcomeOf(response);
  assert.equal(complete, true);
  assert.ok(bytes.equals(file.subarray(file.length - 65536)), "the last bytes of the file, not some from its start");
  assert.equal(host.ranges[1], `bytes=${file.length - 65536 + 3000}-${file.length - 1}`, `asked ${host.ranges.join(", ")}`);
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: `${unit}=-65536` } });
  assert.deepEqual(await bodyOf(again), file.subarray(file.length - 65536), "asked again, the same last bytes");
});
}

test("a read of the last bytes that a player left early is handed on, the next time, from where those bytes start", async (t) => {
  const file = filmBytes(256 * 1024);
  const start = file.length - 65536;
  const host = await scriptedHost(t, (req, res, index) => {
    if (index === 0) {
      // The first few of the last 64 KiB, and then nothing until the player leaves.
      res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${start}-${file.length - 1}/${file.length}`, "content-length": 65536, etag: "\"a\"" });
      return void res.write(file.subarray(start, start + 3000));
    }
    answerVersion(req, res, file, "\"a\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), answerHeaders: realAnswerHeaders });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const leaving = new AbortController();
  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=-65536" }, signal: leaving.signal });
  const reader = first.body!.getReader();
  for (let got = 0; got < 3000;) got += (await reader.read()).value?.length ?? 3000;
  leaving.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=-65536" } });
  assert.equal(again.headers.get("content-range"), `bytes ${start}-${file.length - 1}/${file.length}`, `${again.status} ${JSON.stringify([...again.headers])} asked ${host.ranges.join(", ")}`);
  const { complete, bytes } = await outcomeOf(again);
  assert.equal(complete, true, `asked ${host.ranges.join(", ")}`);
  assert.ok(bytes.equals(file.subarray(start)), "the last bytes of the file");
  assert.equal(host.ranges[1], `bytes=${start + 3000}-${file.length - 1}`, `asked ${host.ranges.join(", ")}`);
});

test("the TV's seek read that came without a validator is not served again once the source serves another version of the same size", async (t) => {
  // From the third GPT Astra 6.3 review: a host whose whole-file answers carry an ETag and whose
  // parts carry none; the shared read of the seek outlived the version it was read under.
  const MIB = 1024 * 1024;
  const a = filmBytes(8 * MIB);
  const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
  let current = { file: a, etag: "\"a\"" };
  const host = await scriptedHost(t, (req, res) => {
    if (!req.headers.range) {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": current.file.length, etag: current.etag });
      return void res.end(current.file);
    }
    const part = partOf(current.file, String(req.headers.range));
    res.writeHead(206, { ...part.headers, "content-type": "video/mp4" });
    res.end(current.file.subarray(part.start, part.end + 1));
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const tv = (range?: string) => fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, ...(range ? { range } : {}) } });
  assert.ok((await bodyOf(await tv()))!.equals(a));
  const seek = `bytes=${7 * MIB}-`;
  assert.ok((await bodyOf(await tv(seek)))!.equals(a.subarray(7 * MIB)));
  current = { file: b, etag: "\"b\"" };
  assert.ok((await bodyOf(await tv()))!.equals(b));
  const before = host.ranges.length;
  const again = await tv(seek);
  const { complete, bytes } = await outcomeOf(again);
  assert.equal(complete, true);
  assert.ok(bytes.equals(b.subarray(7 * MIB)), "the version the source serves now");
  assert.ok(host.ranges.length > before, "asked the source, not the read of the old version");
});

test("the TV's seek read without a validator that breaks off is not picked up from another version of the same size", async (t) => {
  const MIB = 1024 * 1024;
  const a = filmBytes(MIB);
  const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
  const host = await scriptedHost(t, (req, res, index) => {
    // The TV's start establishes version A.
    if (index === 0) return void answerVersion(req, res, a, "\"a\"");
    const part = partOf(a, String(req.headers.range));
    if (index === 1) {
      // The seek: version A's bytes with no validator, and then the transfer breaks off.
      res.writeHead(206, { ...part.headers, "content-type": "video/mp4" });
      res.write(a.subarray(part.start, part.start + 3000));
      return void setTimeout(() => res.destroy(), 30);
    }
    answerVersion(req, res, b, "\"b\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const start = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
  assert.ok((await bodyOf(start))!.equals(a));
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=1000-" } });
  const { complete, bytes } = await outcomeOf(response);
  assert.equal(complete, false, `the response was cut; asked ${host.ranges.join(", ")}`);
  assert.ok(bytes.equals(a.subarray(1000, 1000 + bytes.length)), `${bytes.length} bytes: only version A's, never B's spliced on`);
});

test("a cached start without a validator is not handed on to another version of the same size", async (t) => {
  // From the Grok review of the fourth round: the continuation of a cached start skipped the version it was read under.
  const a = filmBytes(256 * 1024);
  const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
  const start = a.length - 65536;
  const host = await scriptedHost(t, (req, res, index) => {
    if (index === 0) return void answerVersion(req, res, a, "\"a\"");
    if (index === 1) {
      // Version A's last bytes with no validator: the first few, then nothing until the player leaves.
      res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${start}-${a.length - 1}/${a.length}`, "content-length": 65536 });
      return void res.write(a.subarray(start, start + 3000));
    }
    answerVersion(req, res, b, "\"b\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), answerHeaders: realAnswerHeaders });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  assert.ok((await bodyOf(await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } })))!.equals(a));
  const leaving = new AbortController();
  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=-65536" }, signal: leaving.signal });
  const reader = first.body!.getReader();
  for (let got = 0; got < 3000;) got += (await reader.read()).value?.length ?? 3000;
  leaving.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const again = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=-65536" } });
  const { complete, bytes } = await outcomeOf(again);
  assert.equal(complete, false, `cut rather than spliced; asked ${host.ranges.join(", ")}`);
  assert.ok(bytes.equals(a.subarray(start, start + bytes.length)), `${bytes.length} bytes: only version A's`);
});

test("a read of the last bytes whose head gives no total is cut when it breaks off, never picked up from the start of the file", async (t) => {
  const file = filmBytes(256 * 1024);
  const start = file.length - 65536;
  const host = await scriptedHost(t, (req, res, index) => {
    if (index === 0) {
      // A total the host does not know, and the transfer breaks off.
      res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${start}-${file.length - 1}/*`, "content-length": 65536 });
      res.write(file.subarray(start, start + 3000));
      return void setTimeout(() => res.destroy(), 30);
    }
    answerVersion(req, res, file, "\"a\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads(), answerHeaders: realAnswerHeaders });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", range: "bytes=-65536" } });
  const { complete, bytes } = await outcomeOf(response);
  assert.equal(complete, false, `cut; asked ${host.ranges.join(", ")}`);
  assert.ok(bytes.equals(file.subarray(start, start + bytes.length)), `${bytes.length} bytes: only the last ones`);
});

test("the TV's seek read that came before the source's first validator leaves with that version", async (t) => {
  // From the Grok review of the fourth round: a read without a validator from before the first
  // ETag was known stayed with every later version of the same size.
  const MIB = 1024 * 1024;
  const a = filmBytes(8 * MIB);
  const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
  let current = { file: a, etag: "\"a\"" };
  const host = await scriptedHost(t, (req, res) => {
    if (!req.headers.range) {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": current.file.length, etag: current.etag });
      return void res.end(current.file);
    }
    const part = partOf(current.file, String(req.headers.range));
    res.writeHead(206, { ...part.headers, "content-type": "video/mp4" });
    res.end(current.file.subarray(part.start, part.end + 1));
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const tv = (range?: string) => fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, ...(range ? { range } : {}) } });
  const seek = `bytes=${MIB}-`;
  assert.ok((await bodyOf(await tv(seek)))!.equals(a.subarray(MIB)));
  assert.ok((await bodyOf(await tv()))!.equals(a), "the source's first ETag");
  current = { file: b, etag: "\"b\"" };
  assert.ok((await bodyOf(await tv()))!.equals(b));
  const before = host.ranges.length;
  const { complete, bytes } = await outcomeOf(await tv(seek));
  assert.equal(complete, true);
  assert.ok(bytes.equals(b.subarray(MIB)), "the version the source serves now");
  assert.ok(host.ranges.length > before, "asked the source, not the read of the old version");
});

test("the TV's seek whose answer names a version replaced while it waited is asked again for its own range", async (t) => {
  const a = filmBytes(1024 * 1024);
  const b = Buffer.from(a.map((byte) => byte ^ 0x5a));
  const host = await scriptedHost(t, async (req, res, index) => {
    if (index === 1) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return void answerVersion(req, res, a, "\"a\"");
    }
    answerVersion(req, res, index === 0 ? a : b, index === 0 ? "\"a\"" : "\"b\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=0-99" } });
  assert.deepEqual(await bodyOf(first), a.subarray(0, 100));
  const slow = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=1000-" } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const fresh = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
  assert.deepEqual(await bodyOf(fresh), b);
  const late = await slow;
  assert.equal(late.status, 206, `answered ${late.status}`);
  assert.equal(late.headers.get("content-range"), `bytes 1000-${b.length - 1}/${b.length}`);
  assert.deepEqual(await bodyOf(late), b.subarray(1000));
  assert.equal(host.ranges[3], "bytes=1000-", `asked ${host.ranges.join(", ")}`);
});

test("the TV's seek past the end of the version a late answer was replaced by gets the source's 416", async (t) => {
  const a = filmBytes(1024 * 1024);
  const b = Buffer.from(filmBytes(512 * 1024).map((byte) => byte ^ 0x5a));
  const host = await scriptedHost(t, async (req, res, index) => {
    if (index === 1) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return void answerVersion(req, res, a, "\"a\"");
    }
    if (index >= 3) return void res.writeHead(416, { "content-range": `bytes */${b.length}` }).end();
    answerVersion(req, res, index === 0 ? a : b, index === 0 ? "\"a\"" : "\"b\"");
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=0-99" } });
  await bodyOf(first);
  const slow = fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=700000-" } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const fresh = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV } });
  assert.deepEqual(await bodyOf(fresh), b);
  const late = await slow;
  await bodyOf(late);
  assert.equal(late.status, 416);
  assert.equal(late.headers.get("content-range"), `bytes */${b.length}`);
});

test("the TV's start from a host that sends no length is not kept as a cached start", async (t) => {
  const file = filmBytes(2 * 1024 * 1024);
  const host = await scriptedHost(t, (_req, res) => {
    res.writeHead(200, { "content-type": "video/mp4", etag: "\"a\"" });
    res.write(file.subarray(0, 64 * 1024));
  });
  const rangeCache = new RangeCache();
  const harness = await mount(new RemoteReadAhead(), { answerHeaders: realAnswerHeaders, rangeCache });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  const controller = new AbortController();
  const first = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV }, signal: controller.signal });
  assert.equal(first.status, 200);
  const reader = first.body!.getReader();
  for (let got = 0; got < 64 * 1024;) got += (await reader.read()).value!.length;
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(rangeCache.size, 0, "a start whose length nobody knows was kept");
});

test("an answer whose length contradicts the range it names is neither served nor kept", async (t) => {
  const file = filmBytes(1024 * 1024);
  const host = await scriptedHost(t, (_req, res) => {
    res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes 0-999/${file.length}`, "content-length": 500, etag: "\"a\"" });
    res.end(file.subarray(0, 500));
  });
  const harness = await mount(new RemoteReadAhead(), { sharedReads: roomyReads() });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: `${host.base}/film.mp4` } as StreamItem, ADA).resourceId;
  for (let ask = 0; ask < 2; ask += 1) {
    const response = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "user-agent": TV, range: "bytes=0-999" } });
    await bodyOf(response);
    assert.equal(response.status, 502, `ask ${ask + 1} was answered ${response.status}`);
  }
  assert.equal(host.ranges.length, 2, "the second ask was not answered from a cache");
});

test("a demuxer's read whose block cannot tell the size gets through to a source that allows one connection", { timeout: 20_000 }, async (t) => {
  const MIB = 1024 * 1024;
  const file = filmBytes(8 * MIB);
  // A bounded range is answered with its own end as the total and trickles; the rest of the file honestly.
  const host = await oneConnectionHost(t, (req, res) => {
    const range = String(req.headers.range ?? "bytes=0-");
    const part = partOf(file, range);
    if (/^bytes=\d+-\d+$/.test(range)) {
      res.writeHead(206, { ...part.headers, "content-type": "video/mp4", "content-range": `bytes ${part.start}-${part.end}/${part.end + 1}` });
      return void res.write(file.subarray(part.start, part.start + 1024));
    }
    answerVersion(req, res, file, "\"a\"");
  });
  const harness = await mount(new RemoteReadAhead(), { internalMediaRequest: (req) => req.headers["x-internal"] === "1" });
  t.after(harness.close);
  const resourceId = registry.mediaStream({ url: host.url } as StreamItem, ADA).resourceId;
  const read = await fetch(`${harness.base}/api/media/${resourceId}`, { headers: { "x-user": "ada", "x-internal": "1", range: "bytes=0-" } });
  assert.equal(read.status, 206, `answered ${read.status}`);
  assert.deepEqual(await bodyOf(read), file);
});
