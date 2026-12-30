import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import { withProxiedArtwork } from "../addon-view.js";
import type { DownloadQueue } from "../downloads.js";
import { messageKeyOf } from "../errors.js";
import { ImageProxy } from "../images.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import type { MediaServerAuthority, MediaServerManager } from "../media-server-manager.js";
import { prepareMediaServerConfiguration } from "../media-server-store.js";
import { assertStillAdmin, ForbiddenError } from "../roles.js";
import { publicAddon, setFetchTransport } from "../security.js";
import { defaultInstanceSettings, defaultPrefs, type State, type Store, type StoredSourceProfile, type UserPrefs } from "../store.js";
import type { AddonRecord } from "../types.js";
import { emptyUserData, type Role, type UserData, type UserRecord } from "../users.js";
import { HOME_FILTER_LIMIT, HOME_SPOTLIGHT_LIMIT, homeCatalogRowId, homeFeedSelectionKey, homeFilterRowId, type HomeLayout } from "../home.js";
import { RULE_PRESETS, SOURCE_PROFILE_IDS } from "../source-profiles.js";
import { STREAM_SORTS } from "../stream-sort.js";
import { DEFAULT_SUBTITLE_STYLE } from "../subtitle-style.js";
import { isSettingsImportPath, registerSettingsRoutes, type SettingsDeps } from "./settings.js";

const ADA = "usr_00000001";
const BOB = "usr_00000002";
const CAROL = "usr_00000003";
const sourceAddon = (manifestUrl = "https://source.example/manifest.json"): AddonRecord => ({
  key: "source",
  manifestUrl,
  role: "source",
  enabled: true,
  globalSearch: true,
  addedAt: "2026-01-01T00:00:00.000Z",
  manifest: { id: "source", name: "Source", version: "1.0.0", resources: [{ name: "stream" }] },
  downloadSettings: {
    movie: { subfolder: "", layout: "flat" },
    series: { subfolder: "", layout: "flat" },
  },
});

interface Harness {
  base: string;
  state: State;
  onStopContent?: (opts: { userId?: string; libraryId?: string; addonKey?: string }) => void;
  onFlush?: () => Promise<void>;
  /** How many writes are waiting for `releaseWrites`, so a test can interleave two of them. */
  pendingWrites(): number;
  /** How many writes the route made in total, so a test can prove they landed together. */
  writes(): number;
  /** How many of those writes found nothing to change and were not persisted. */
  skipped(): number;
  metaInvalidations(): number;
  queueChanges(): number;
  holdWrites(): void;
  releaseWrites(): void;
  close(): Promise<void>;
}

interface MountOptions {
  publicAddonView?: SettingsDeps["publicAddonView"];
  conversion?: "hardware" | "software" | "none" | "pending";
  bitrateControl?: boolean;
}

/** The routes read the instance half and one person's half out of the same state object, so
 *  the harness keeps a real one and remembers which caller a request speaks for. */
const mount = async (options: MountOptions = {}): Promise<Harness> => {
  const state = {
    // `users` lives in the state, not only behind a stub: a mutator reads the state, and the
    // write-time role check is one of the things that does.
    users: [
      { id: ADA, username: "ada", role: "admin", secret: "ada-secret", passwordHash: "", createdAt: "", permissions: { downloadToLibrary: true, downloadToDevice: true }, permissionsVersion: 0 },
      { id: BOB, username: "bob", role: "admin", secret: "bob-secret", passwordHash: "", createdAt: "", permissions: { downloadToLibrary: true, downloadToDevice: true }, permissionsVersion: 0 },
      { id: CAROL, username: "carol", role: "user", secret: "carol-secret", passwordHash: "", createdAt: "", permissions: { downloadToLibrary: false, downloadToDevice: true }, permissionsVersion: 0 },
    ] as UserRecord[],
    addons: [],
    libraries: [],
    sourceProfiles: RULE_PRESETS.map((preset) => ({
      id: preset.id,
      revision: 1,
      template: preset.template,
      nameKey: preset.nameKey,
      parameters: preset.rules,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    })),
    settings: { ...defaultInstanceSettings(), realDebridToken: "rd-token", tmdbApiKey: "tmdb-key" },
    defaultsInstalled: true,
    userData: {
      [ADA]: { ...emptyUserData(), prefs: { ...defaultPrefs(), uiLanguage: "en" } },
      [BOB]: { ...emptyUserData(), prefs: { ...defaultPrefs(), uiLanguage: "cs", mergeByName: false } },
      [CAROL]: { ...emptyUserData(), prefs: { ...defaultPrefs(), uiLanguage: "en" } },
    },
  } as State;
  const callers: Record<string, { username: string; role: Role }> = {
    [ADA]: { username: "ada", role: "admin" },
    [BOB]: { username: "bob", role: "admin" },
    [CAROL]: { username: "carol", role: "user" },
  };
  const userIdOf = (req: express.Request) =>
    req.header("x-user") === "bob" ? BOB : req.header("x-user") === "carol" ? CAROL : ADA;
  const prefsOf = (req?: express.Request): UserPrefs =>
    req ? { ...defaultPrefs(), ...state.userData?.[userIdOf(req)]?.prefs as Partial<UserPrefs> } : defaultPrefs();

  // Declared before the routes so a test can hook the sweep after mounting.
  const harness = { state } as Harness;
  // A write can be held, so a request that awaits before its write can be interleaved.
  let held: Array<() => void> = [];
  let holding = false;
  let writes = 0;
  let skipped = 0;
  let metaInvalidations = 0;
  let queueChanges = 0;
  const exportedConnection = { id: `mconn_${"1".repeat(32)}`, provider: "jellyfin" as const, name: "Home", baseUrl: "http://media.example", allowLan: false, allowLoopback: false, serverId: "server-1", accountId: "account-1" };
  const exportedLibrary = { id: `rlib_${"2".repeat(32)}`, connectionId: exportedConnection.id, remoteId: "remote-1", name: "Films", type: "movie" as const, order: 0, showOnHome: true, showInContinueWatching: true };
  // The media-server half of the settings surface, reduced to what these routes ask of it: a
  // metadata-only export an administrator alone may read, and a replacement that lands in the
  // same single write as the settings mutator it is handed.
  const mediaServers = {
    exportConfiguration: (authority: MediaServerAuthority) => {
      assertStillAdmin(state.users ?? [], authority.actor);
      if (authority.actor.id !== ADA) throw new ForbiddenError();
      return { version: 1 as const, connections: [exportedConnection], libraries: [exportedLibrary] };
    },
    restoreSettingsConfiguration: async (
      authority: MediaServerAuthority,
      metadata: unknown,
      mutate: (value: State) => void,
    ) => {
      if (authority.actor.id !== ADA) throw new ForbiddenError();
      const prepared = prepareMediaServerConfiguration(metadata);
      await deps.store.update((value) => {
        mutate(value);
        value.mediaConnections = prepared.connections;
        value.remoteLibraries = prepared.libraries;
      });
    },
  } as unknown as MediaServerManager;
  const deps: SettingsDeps = {
    store: {
      settings: () => state.settings,
      addons: () => state.addons,
      users: () => state.users,
      libraries: () => state.libraries,
      sourceProfiles: () => state.sourceProfiles ?? [],
      deletedSourceProfileIds: () => state.deletedSourceProfileIds ?? [],
      rehearse: <T>(work: (value: State) => T): T => work(structuredClone(state)),
      update: async (mutate: (value: State) => unknown) => {
        writes += 1;
        if (holding) {
          await new Promise<void>((resolve, reject) => {
            held.push(() => { try { if (mutate(state) === false) skipped += 1; resolve(); } catch (error) { reject(error); } });
          });
          return;
        }
        if (mutate(state) === false) skipped += 1;
      },
    } as unknown as Store,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser: (req) => (state.users ?? []).find((user) => user.id === userIdOf(req)) as UserRecord,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async (opts) => { harness.onStopContent?.(opts); },
    STREAM_SORTS,
    accountIdOf: (req) => (req ? userIdOf(req) : ADA),
    invalidateLibrary: () => undefined,
    invalidateLibraryMeta: () => { metaInvalidations += 1; },
    mediaServers,
    metaCache: new Map(),
    metaStore: {
      flush: async () => harness.onFlush?.(),
      updateAll: async (mutate: (file: { meta: Record<string, unknown> }) => void) => { mutate({ meta: {} }); },
    } as unknown as LibraryMetaStore,
    mutateData: (current: State, id: string, mutate: (data: UserData) => void) => {
      const data = current.userData?.[id] ?? emptyUserData();
      mutate(data);
      current.userData = { ...(current.userData ?? {}), [id]: data };
    },
    playback: {
      conversionState: () => options.conversion ?? "hardware",
      bitrateControl: () => options.bitrateControl ?? true,
    },
    prefsOf,
    queue: { changed: () => { queueChanges += 1; } } as unknown as DownloadQueue,
    streamCache: new Map(),
    publicAddonView: options.publicAddonView ?? ((addon) => publicAddon(addon)),
  };
  const app = express();
  app.use(express.json());
  registerSettingsRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  harness.base = `http://127.0.0.1:${port}`;
  harness.pendingWrites = () => held.length;
  harness.writes = () => writes;
  harness.skipped = () => skipped;
  harness.metaInvalidations = () => metaInvalidations;
  harness.queueChanges = () => queueChanges;
  harness.holdWrites = () => { holding = true; };
  harness.releaseWrites = () => { const waiting = held; held = []; for (const run of waiting) run(); };
  harness.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return harness;
};

const api = (base: string, pathname: string, init: { method?: string; body?: unknown; user?: "ada" | "bob" | "carol" } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.user ? { "x-user": init.user } : {}),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

test("GET /api/settings answers the instance half and the caller's own preferences", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const ada = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  const bob = await (await api(harness.base, "/api/settings", { user: "bob" })).json() as Record<string, unknown>;

  assert.equal(ada.concurrentDownloads, harness.state.settings.concurrentDownloads, "the instance half is there");
  assert.equal(ada.uiLanguage, "en");
  assert.equal(bob.uiLanguage, "cs", "each caller reads their own preferences");
  assert.equal(ada.mergeByName, true);
  assert.equal(bob.mergeByName, false);
});

test("GET /api/settings answers the configured booleans and never the stored secrets", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const body = await (await api(harness.base, "/api/settings")).json() as Record<string, unknown>;

  assert.equal("realDebridToken" in body, false);
  assert.equal("tmdbApiKey" in body, false);
  assert.equal(body.realDebridConfigured, true);
  assert.equal(body.tmdbConfigured, true);
});

test("an administrator can save an MDBList key and only its configured state is returned", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const requests: string[] = [];
  setFetchTransport(async (url) => {
    requests.push(url.toString());
    return Response.json({ username: "ada" });
  });
  t.after(() => setFetchTransport());

  const saved = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { mdblistApiKey: "  mdblist-secret  " },
  });
  assert.equal(saved.status, 200);
  assert.equal(harness.state.settings.mdblistApiKey, "mdblist-secret");
  assert.equal(requests.length, 1);
  const verifyUrl = new URL(requests[0]!);
  assert.equal(verifyUrl.origin + verifyUrl.pathname, "https://api.mdblist.com/user");
  assert.equal(verifyUrl.searchParams.get("apikey"), "mdblist-secret");

  const admin = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.equal("mdblistApiKey" in admin, false);
  assert.equal(admin.mdblistConfigured, true);
  const ordinary = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;
  assert.equal("mdblistApiKey" in ordinary, false);
  assert.equal("mdblistConfigured" in ordinary, false);
});

test("a refused MDBList key is not stored and an empty key removes the saved one", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.settings.mdblistApiKey = "old-secret";
  let requests = 0;
  setFetchTransport(async () => {
    requests += 1;
    return Response.json({ error: "unauthorized" }, { status: 401 });
  });
  t.after(() => setFetchTransport());

  const refused = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { mdblistApiKey: "refused-secret" },
  });
  assert.equal(refused.status, 400);
  assert.equal((await refused.json() as { messageKey?: string }).messageKey, "err.mdblistKeyRejected");
  assert.equal(harness.state.settings.mdblistApiKey, "old-secret");

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { mdblistApiKey: "" },
  });
  assert.equal(cleared.status, 200);
  assert.equal("mdblistApiKey" in harness.state.settings, false);
  assert.equal(requests, 1);
});

test("an ordinary account cannot set an MDBList key", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  let requests = 0;
  setFetchTransport(async () => {
    requests += 1;
    return Response.json({});
  });
  t.after(() => setFetchTransport());

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { mdblistApiKey: "not-allowed" },
  });
  assert.equal(response.status, 403);
  assert.equal(requests, 0);
  assert.equal(harness.state.settings.mdblistApiKey, undefined);
});

test("an administrator can set and clear a public Trakt client id without a verification call", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  let requests = 0;
  setFetchTransport(async () => {
    requests += 1;
    return Response.json({});
  });
  t.after(() => setFetchTransport());

  const clientId = "  trakt_client-id_1234567890  ";
  const saved = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { traktClientId: clientId },
  });
  assert.equal(saved.status, 200);
  assert.equal(harness.state.settings.traktClientId, "trakt_client-id_1234567890");
  assert.equal(requests, 0);
  const admin = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.equal(admin.traktClientId, "trakt_client-id_1234567890");
  const ordinary = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;
  assert.equal("traktClientId" in ordinary, false);

  const malformed = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { traktClientId: "too-short" },
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  assert.equal(harness.state.settings.traktClientId, "trakt_client-id_1234567890");

  const forbidden = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { traktClientId: "another_client-id_1234567890" },
  });
  assert.equal(forbidden.status, 403);

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { traktClientId: "" },
  });
  assert.equal(cleared.status, 200);
  assert.equal("traktClientId" in harness.state.settings, false);
});

test("a metadata language change rebuilds entries without dropping the file walk", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "ada", body: { uiLanguage: "cs" } });

  assert.equal(response.status, 200);
  assert.equal(harness.metaInvalidations(), 1);
});

test("GET /api/settings tells an ordinary account nothing about the instance it cannot act on", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const carol = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;

  for (const key of ["concurrentDownloads", "parallelPerProvider", "downloadSegments", "libraryAutoScan",
    "libraryScanPauseOnDownload", "logLevel", "addonRefreshHours", "defaultMovieLibrary", "defaultSeriesLibrary",
    "tmdbConfigured", "mdblistConfigured", "realDebridToken", "tmdbApiKey", "mdblistApiKey"]) {
    assert.equal(key in carol, false, `${key} is the operator's business`);
  }
  // Kept on purpose: without the one the interface offers torrent sources it cannot save,
  // and without the other it frames a trailer the instance meant to send to a new tab.
  assert.equal(carol.realDebridConfigured, true);
  assert.equal(carol.secureMode, harness.state.settings.secureMode);
  assert.equal(carol.uiLanguage, "en", "its own half arrives whole");
  assert.equal(carol.tileSize, "medium");
  assert.equal(carol.homeTileShape, "wide", "the Home tile shape defaults to wide");
  assert.equal(carol.startView, "home", "the start page defaults to Home");

  const ada = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.equal(ada.concurrentDownloads, harness.state.settings.concurrentDownloads, "an administrator still reads it all");
  assert.equal(ada.addonRefreshHours, harness.state.settings.addonRefreshHours);
  assert.equal(ada.tmdbConfigured, true);
  assert.equal(typeof ada.serverTimeZone, "string");
  assert.equal("serverTimeZone" in carol, false);
});

test("PATCH /api/settings stores, reads and clears the download window for administrators", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const stored = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { downloadWindow: { start: "22:00", end: "06:00" } },
  });
  assert.equal(stored.status, 200);
  assert.deepEqual(harness.state.settings.downloadWindow, { start: "22:00", end: "06:00" });
  const read = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.deepEqual(read.downloadWindow, { start: "22:00", end: "06:00" });
  assert.equal(typeof read.serverTimeZone, "string");

  const ordinary = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;
  assert.equal("downloadWindow" in ordinary, false);

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { downloadWindow: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal("downloadWindow" in harness.state.settings, false);
  assert.equal(harness.queueChanges(), 2, "the queue applies each boundary immediately");
});

test("PATCH /api/settings refuses an invalid download window before writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const before = harness.writes();
  for (const downloadWindow of [
    { start: "01:00", end: "01:00" },
    { start: "25:00", end: "07:00" },
    { start: "01:00" },
  ]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "ada",
      body: { downloadWindow },
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.downloadWindowInvalid");
  }
  assert.equal(harness.writes(), before, "nothing reaches store.update");
  assert.equal(harness.state.settings.downloadWindow, undefined);
});

test("PATCH /api/settings refuses downloadWindow for an ordinary account", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const before = harness.writes();
  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { downloadWindow: { start: "01:00", end: "07:00" } },
  });
  assert.equal(response.status, 403);
  assert.equal(harness.writes(), before);
  assert.equal(harness.state.settings.downloadWindow, undefined);
});

test("PATCH /api/settings stores, reads and clears home network ranges for administrators", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const stored = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { homeNetworks: [" 100.101.42.9/16 ", "2001:DB8::1"] },
  });
  assert.equal(stored.status, 200);
  assert.deepEqual(harness.state.settings.homeNetworks, ["100.101.0.0/16", "2001:db8::1/128"]);
  const read = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.deepEqual(read.homeNetworks, ["100.101.0.0/16", "2001:db8::1/128"]);

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { homeNetworks: [] },
  });
  assert.equal(cleared.status, 200);
  assert.equal("homeNetworks" in harness.state.settings, false);
});

test("PATCH /api/settings refuses home networks for an ordinary account and GET keeps them private", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.settings.homeNetworks = ["100.101.0.0/16"];
  const before = harness.writes();

  const ordinary = await api(harness.base, "/api/settings", { user: "carol" });
  assert.equal("homeNetworks" in (await ordinary.json() as Record<string, unknown>), false);
  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { homeNetworks: ["203.0.113.0/24"] },
  });

  assert.equal(response.status, 403);
  assert.equal(harness.writes(), before);
  assert.deepEqual(harness.state.settings.homeNetworks, ["100.101.0.0/16"]);
});

test("PATCH /api/settings refuses an invalid home network before writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const before = harness.writes();

  for (const homeNetworks of [["100.101.0.0/16", "::/1"], "100.101.0.0/16"]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "ada",
      body: { homeNetworks },
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.homeNetworkInvalid");
  }
  assert.equal(harness.writes(), before);
  assert.equal(harness.state.settings.homeNetworks, undefined);
});

test("PATCH /api/settings writes nothing when the home network ranges are unchanged", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  assert.equal((await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { homeNetworks: ["100.101.0.0/16"] },
  })).status, 200);
  const persisted = harness.writes() - harness.skipped();
  const skipped = harness.skipped();
  const repeated = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { homeNetworks: ["100.101.42.9/16"] },
  });

  assert.equal(repeated.status, 200);
  assert.equal(harness.writes() - harness.skipped(), persisted);
  assert.equal(harness.skipped(), skipped + 1);
  assert.deepEqual(harness.state.settings.homeNetworks, ["100.101.0.0/16"]);
});

test("settings expose remote quality and encoder state to administrators only", async (t) => {
  const harness = await mount({ conversion: "pending", bitrateControl: false });
  t.after(harness.close);
  harness.state.settings.remoteQualityDefault = 720;

  const admin = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.equal(admin.remoteQualityDefault, 720);
  assert.equal(admin.conversion, "pending");
  assert.equal(admin.bitrateControl, false);

  const ordinary = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;
  assert.equal("remoteQualityDefault" in ordinary, false);
  assert.equal("conversion" in ordinary, false);
  assert.equal("bitrateControl" in ordinary, false);
});

test("PATCH /api/settings stores, reads and clears the remote quality default", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const stored = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { remoteQualityDefault: 720 },
  });
  assert.equal(stored.status, 200);
  assert.equal((await stored.json() as { remoteQualityDefault?: number }).remoteQualityDefault, 720);
  assert.equal(harness.state.settings.remoteQualityDefault, 720);

  const persisted = harness.writes() - harness.skipped();
  const skipped = harness.skipped();
  assert.equal((await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { remoteQualityDefault: 720 },
  })).status, 200);
  assert.equal(harness.writes() - harness.skipped(), persisted);
  assert.equal(harness.skipped(), skipped + 1);

  assert.equal((await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { secureMode: false },
  })).status, 200);
  assert.equal(harness.state.settings.remoteQualityDefault, 720, "an absent key leaves the limit alone");

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { remoteQualityDefault: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal("remoteQualityDefault" in harness.state.settings, false);
});

test("only an administrator switches protected sources on, and an ordinary account is not told", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const patch = (user: "ada" | "carol", protectedPlayback: unknown) => api(harness.base, "/api/settings", { method: "PATCH", user, body: { protectedPlayback } });
  assert.equal((await patch("carol", true)).status, 403);
  assert.equal(harness.state.settings.protectedPlayback, undefined);
  assert.equal((await (await patch("ada", true)).json() as { protectedPlayback?: boolean }).protectedPlayback, true);
  const member = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;
  assert.equal("protectedPlayback" in member, false);
  // The answer names the value, or the page would keep showing the old one.
  assert.equal((await (await patch("ada", false)).json() as { protectedPlayback?: boolean }).protectedPlayback, false);
  await patch("ada", "yes");
  assert.equal(harness.state.settings.protectedPlayback, false);
});

test("PATCH /api/settings refuses invalid remote quality defaults before writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const persisted = harness.writes() - harness.skipped();

  for (const remoteQualityDefault of ["none", "720", 360, 1080.5, true]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "ada",
      body: { remoteQualityDefault },
    });
    assert.equal(response.status, 400, JSON.stringify(remoteQualityDefault));
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.remoteQualityInvalid");
  }
  assert.equal(harness.writes() - harness.skipped(), persisted);
  assert.equal(harness.state.settings.remoteQualityDefault, undefined);
});

test("PATCH /api/settings refuses a remote quality default to an ordinary account", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const persisted = harness.writes() - harness.skipped();

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQualityDefault: 720 },
  });
  assert.equal(response.status, 403);
  assert.equal(harness.writes() - harness.skipped(), persisted);
  assert.equal(harness.state.settings.remoteQualityDefault, undefined);
});

test("PATCH /api/settings stores an adult's own inherit, none and tier choices", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const none = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: "none" },
  });
  assert.equal(none.status, 200);
  assert.equal((await none.json() as { remoteQuality?: unknown }).remoteQuality, "none");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.remoteQuality, "none");

  const saved = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { tileSize: "large" },
  });
  assert.equal(saved.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.remoteQuality, "none", "an absent key leaves it alone");

  const tier = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: 480 },
  });
  assert.equal(tier.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.remoteQuality, 480);

  const inherit = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: null },
  });
  assert.equal(inherit.status, 200);
  assert.equal("remoteQuality" in (await inherit.json() as Record<string, unknown>), false);
  assert.equal("remoteQuality" in (harness.state.userData?.[CAROL]?.prefs ?? {}), false);
});

test("PATCH /api/settings writes nothing when a personal remote quality is unchanged", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  assert.equal((await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: 720 },
  })).status, 200);
  const persisted = harness.writes() - harness.skipped();
  const skipped = harness.skipped();
  assert.equal((await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: 720 },
  })).status, 200);
  assert.equal(harness.writes() - harness.skipped(), persisted);
  assert.equal(harness.skipped(), skipped + 1);
});

test("PATCH /api/settings refuses invalid personal remote quality before writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const persisted = harness.writes() - harness.skipped();

  for (const remoteQuality of ["1080p", "720", 360, 0, true]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "carol",
      body: { remoteQuality },
    });
    assert.equal(response.status, 400, JSON.stringify(remoteQuality));
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.remoteQualityInvalid");
  }
  assert.equal(harness.writes() - harness.skipped(), persisted);
});

test("an adult cannot set another account's remote quality through settings", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  assert.equal((await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: 720 },
  })).status, 200);
  assert.equal(harness.state.userData?.[BOB]?.prefs.remoteQuality, undefined);

  const persisted = harness.writes() - harness.skipped();
  const refused = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: 480, userId: BOB },
  });
  assert.equal(refused.status, 403);
  assert.equal(harness.writes() - harness.skipped(), persisted);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.remoteQuality, 720);
  assert.equal(harness.state.userData?.[BOB]?.prefs.remoteQuality, undefined);
});

test("an account made a child is no longer asked about unnamed sounds", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const carol = harness.state.users!.find((user) => user.id === CAROL)!;
  harness.state.userData![CAROL]!.prefs.askUnderstood = true;
  const read = async () => await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;
  assert.equal((await read()).askUnderstood, true);
  carol.child = true;
  assert.equal((await read()).askUnderstood, undefined);
});

test("a child account cannot set its own remote quality", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const carol = harness.state.users?.find((user) => user.id === CAROL)!;
  carol.child = true;
  const persisted = harness.writes() - harness.skipped();

  for (const remoteQuality of [720, "none", null]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "carol",
      body: { remoteQuality },
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.notAllowed");
  }
  assert.equal(harness.writes() - harness.skipped(), persisted);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.remoteQuality, undefined);
});

test("an account made a child while its own limit change waited cannot lift the limit it was given", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.holdWrites();

  const lifting = api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: "none" },
  });
  while (harness.pendingWrites() < 1) await new Promise((resolve) => setImmediate(resolve));
  // The administrator's change lands first: Carol is a child now, held to 480p.
  harness.state.users!.find((user) => user.id === CAROL)!.child = true;
  harness.state.userData![CAROL]!.prefs.remoteQuality = 480;
  harness.releaseWrites();

  assert.equal((await lifting).status, 403);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.remoteQuality, 480);
});

test("a limit change that waited while its account was deleted writes nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.holdWrites();

  const writing = api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { remoteQuality: 720 },
  });
  while (harness.pendingWrites() < 1) await new Promise((resolve) => setImmediate(resolve));
  harness.state.users = harness.state.users!.filter((user) => user.id !== CAROL);
  delete harness.state.userData![CAROL];
  harness.releaseWrites();

  assert.equal((await writing).status, 403);
  assert.equal(harness.state.userData?.[CAROL], undefined);
});

test("remote quality defaults and overrides survive a backup round trip", async (t) => {
  const source = await mount();
  t.after(source.close);
  source.state.settings.remoteQualityDefault = 720;
  source.state.userData![ADA]!.prefs.remoteQuality = "none";

  const backup = await (await api(source.base, "/api/settings/export", { user: "ada" })).json() as {
    settings: { remoteQualityDefault?: unknown; remoteQuality?: unknown };
  };
  assert.equal(backup.settings.remoteQualityDefault, 720);
  assert.equal(backup.settings.remoteQuality, "none");

  const target = await mount();
  t.after(target.close);
  assert.equal((await api(target.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backup,
  })).status, 200);
  assert.equal(target.state.settings.remoteQualityDefault, 720);
  assert.equal(target.state.userData?.[ADA]?.prefs.remoteQuality, "none");
});

test("a backup without remote quality clears an existing account override", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![ADA]!.prefs.remoteQuality = 1080;

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings",
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: { concurrentDownloads: 2 },
      addons: [],
      libraries: [],
    },
  });
  assert.equal(response.status, 200);
  assert.equal("remoteQuality" in harness.state.userData![ADA]!.prefs, false);
  assert.equal("remoteQualityDefault" in harness.state.settings, false);
});

test("PATCH /api/settings stores and clears the download speed limit for administrators", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const stored = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { downloadSpeedLimitMbps: 20 },
  });
  assert.equal(stored.status, 200);
  assert.equal(harness.state.settings.downloadSpeedLimitMbps, 20);
  const read = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.equal(read.downloadSpeedLimitMbps, 20);
  const ordinary = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;
  assert.equal("downloadSpeedLimitMbps" in ordinary, false);

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { downloadSpeedLimitMbps: 0 },
  });
  assert.equal(cleared.status, 200);
  assert.equal("downloadSpeedLimitMbps" in harness.state.settings, false);
});

test("PATCH /api/settings refuses a speed limit outside the offered values before writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const seeded = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { downloadSpeedLimitMbps: 20 },
  });
  assert.equal(seeded.status, 200);
  const before = harness.writes();
  for (const downloadSpeedLimitMbps of [8, -5, "fast"]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "ada",
      body: { downloadSpeedLimitMbps },
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.downloadSpeedLimitInvalid");
  }
  assert.equal(harness.writes(), before, "nothing reaches store.update");
  assert.equal(harness.state.settings.downloadSpeedLimitMbps, 20);
});

test("PATCH /api/settings refuses the speed limit for an ordinary account", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const before = harness.writes();
  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { downloadSpeedLimitMbps: 20 },
  });
  assert.equal(response.status, 403);
  assert.equal(harness.writes(), before);
  assert.equal(harness.state.settings.downloadSpeedLimitMbps, undefined);
});

test("PATCH /api/settings answers an ordinary account with the same narrowed view", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { tileSize: "large" } });

  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.tileSize, "large");
  assert.equal("concurrentDownloads" in body, false);
  assert.equal("tmdbConfigured" in body, false);
  assert.equal("mdblistConfigured" in body, false);
});

test("PATCH /api/settings keeps the extra-large tile step and drops an unknown one", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const stored = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { tileSize: "xlarge" } });
  assert.equal((await stored.json() as { tileSize: string }).tileSize, "xlarge");
  const unknown = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { tileSize: "huge" } });
  assert.equal((await unknown.json() as { tileSize: string }).tileSize, "medium");
});

test("PATCH /api/settings stores each library page shape separately", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/settings", {
    method: "PATCH", user: "carol", body: { favoritesTileShape: "wide" },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.favoritesTileShape, "wide");
  assert.equal(body.resumeTileShape, "poster");
  assert.equal(body.followingTileShape, "poster");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.favoritesTileShape, "wide");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.resumeTileShape, "poster");
});

test("PATCH /api/settings stores the lists page shape and falls back to poster for an unknown one", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const stored = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { listsTileShape: "wide" } });
  assert.equal(stored.status, 200);
  const body = await stored.json() as Record<string, unknown>;
  assert.equal(body.listsTileShape, "wide");
  assert.equal(body.favoritesTileShape, "poster");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.listsTileShape, "wide");
  const unknown = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { listsTileShape: "landscape" } });
  assert.equal((await unknown.json() as Record<string, unknown>).listsTileShape, "poster");
});

test("PATCH /api/settings stores the next-episode and segment choices for one account", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { upNextAt: "sec60", skipSegmentsAuto: true, subtitleAutoSync: true, askUnderstood: true, styledSubtitles: true },
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.upNextAt, "sec60");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.skipSegmentsAuto, true);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.subtitleAutoSync, true);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.askUnderstood, true);
  assert.equal(harness.state.userData?.[BOB]?.prefs.askUnderstood, undefined);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.styledSubtitles, true);
  assert.equal(harness.state.userData?.[BOB]?.prefs.styledSubtitles, undefined);
  assert.equal(harness.state.userData?.[BOB]?.prefs.upNextAt, "end");
  assert.equal(harness.state.userData?.[BOB]?.prefs.skipSegmentsAuto, false);
  assert.equal(harness.state.userData?.[BOB]?.prefs.subtitleAutoSync, undefined);
  const body = await response.json() as { upNextAt: string; skipSegmentsAuto: boolean; subtitleAutoSync: boolean };
  assert.equal(body.upNextAt, "sec60");
  assert.equal(body.skipSegmentsAuto, true);
  assert.equal(body.subtitleAutoSync, true);
  const read = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;
  assert.equal(read.upNextAt, "sec60");
  assert.equal(read.skipSegmentsAuto, true);
  assert.equal(read.subtitleAutoSync, true);
  assert.equal(read.askUnderstood, true);
  const other = await (await api(harness.base, "/api/settings", { user: "bob" })).json() as Record<string, unknown>;
  assert.equal(other.askUnderstood, undefined);
});

test("PATCH /api/settings refuses an unknown next-episode choice without writing either value", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.upNextAt = "sec30";
  harness.state.userData![CAROL]!.prefs.skipSegmentsAuto = false;

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { upNextAt: "pct50", skipSegmentsAuto: true },
  });

  assert.equal(response.status, 400);
  assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.upNextAt, "sec30");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.skipSegmentsAuto, false);
});

test("the next-episode and segment choices survive a settings backup round trip", async (t) => {
  const source = await mount();
  t.after(source.close);
  await api(source.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: {
      upNextAt: "sec120", skipSegmentsAuto: true, subtitleAutoSync: true, askUnderstood: true, styledSubtitles: true, hideSpoilers: true, stillWatching: "5",
      secondSubtitleLanguage: "cs", subtitleMenuPreferredOnly: true,
    },
  });
  const backup = await (await api(source.base, "/api/settings/export", { user: "ada" })).json() as {
    settings: {
      upNextAt: string; skipSegmentsAuto: boolean; subtitleAutoSync: boolean; hideSpoilers: boolean; stillWatching: string;
      secondSubtitleLanguage: string; subtitleMenuPreferredOnly: boolean;
    };
  };
  assert.equal(backup.settings.upNextAt, "sec120");
  assert.equal(backup.settings.skipSegmentsAuto, true);
  assert.equal(backup.settings.subtitleAutoSync, true);
  assert.equal(backup.settings.hideSpoilers, true);
  assert.equal(backup.settings.stillWatching, "5");
  assert.equal(backup.settings.secondSubtitleLanguage, "cs");
  assert.equal(backup.settings.subtitleMenuPreferredOnly, true);

  const target = await mount();
  t.after(target.close);
  const restored = await api(target.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backup,
  });

  assert.equal(restored.status, 200);
  assert.equal(target.state.userData?.[ADA]?.prefs.upNextAt, "sec120");
  assert.equal(target.state.userData?.[ADA]?.prefs.skipSegmentsAuto, true);
  assert.equal(target.state.userData?.[ADA]?.prefs.subtitleAutoSync, true);
  assert.equal(target.state.userData?.[ADA]?.prefs.askUnderstood, true);
  assert.equal(target.state.userData?.[ADA]?.prefs.styledSubtitles, true);
  assert.equal(target.state.userData?.[ADA]?.prefs.hideSpoilers, true);
  assert.equal(target.state.userData?.[ADA]?.prefs.stillWatching, "5");
  assert.equal(target.state.userData?.[ADA]?.prefs.secondSubtitleLanguage, "cs");
  assert.equal(target.state.userData?.[ADA]?.prefs.subtitleMenuPreferredOnly, true);
});

test("GET /api/settings defaults hideSpoilers to false and a patch stays with the caller", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const before = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as { hideSpoilers: boolean };
  assert.equal(before.hideSpoilers, false);

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { hideSpoilers: true },
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.hideSpoilers, true);
  assert.equal(harness.state.userData?.[BOB]?.prefs.hideSpoilers, false);
  const body = await response.json() as { hideSpoilers: boolean };
  assert.equal(body.hideSpoilers, true);
  const bob = await (await api(harness.base, "/api/settings", { user: "bob" })).json() as { hideSpoilers: boolean };
  assert.equal(bob.hideSpoilers, false);
});

test("GET /api/settings defaults skipBackSubtitles to true and a patch stays with the caller", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const before = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as { skipBackSubtitles: boolean };
  assert.equal(before.skipBackSubtitles, true);

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { skipBackSubtitles: false },
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.skipBackSubtitles, false);
  assert.equal(harness.state.userData?.[BOB]?.prefs.skipBackSubtitles, true);
  assert.equal((await response.json() as { skipBackSubtitles: boolean }).skipBackSubtitles, false);
  const carol = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as { skipBackSubtitles: boolean };
  const bob = await (await api(harness.base, "/api/settings", { user: "bob" })).json() as { skipBackSubtitles: boolean };
  assert.equal(carol.skipBackSubtitles, false);
  assert.equal(bob.skipBackSubtitles, true);
});

test("GET /api/settings defaults stillWatching to three and a patch stays with the caller", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  delete (harness.state.userData![CAROL]!.prefs as Partial<UserPrefs>).stillWatching;

  const before = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as { stillWatching: string };
  assert.equal(before.stillWatching, "3");

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { stillWatching: "5" },
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.stillWatching, "5");
  assert.equal(harness.state.userData?.[BOB]?.prefs.stillWatching, "3");
  assert.equal((await response.json() as { stillWatching: string }).stillWatching, "5");
  const carol = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as { stillWatching: string };
  const bob = await (await api(harness.base, "/api/settings", { user: "bob" })).json() as { stillWatching: string };
  assert.equal(carol.stillWatching, "5");
  assert.equal(bob.stillWatching, "3");

  const off = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { stillWatching: "off" },
  });
  assert.equal(off.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.stillWatching, "off");
});

test("PATCH /api/settings refuses an unknown still-watching choice without writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.stillWatching = "2";

  for (const stillWatching of ["7", 3]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "carol",
      body: { stillWatching },
    });

    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
    assert.equal(harness.state.userData?.[CAROL]?.prefs.stillWatching, "2");
  }
});

test("GET /api/settings defaults the second subtitle language and menu filter, and patches stay with the caller", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const stored = harness.state.userData![CAROL]!.prefs as Partial<UserPrefs>;
  delete stored.secondSubtitleLanguage;
  delete stored.subtitleMenuPreferredOnly;

  const before = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as {
    secondSubtitleLanguage: string; subtitleMenuPreferredOnly: boolean;
  };
  assert.equal(before.secondSubtitleLanguage, "en");
  assert.equal(before.subtitleMenuPreferredOnly, false);

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { secondSubtitleLanguage: "cs", subtitleMenuPreferredOnly: true },
  });
  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.secondSubtitleLanguage, "cs");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.subtitleMenuPreferredOnly, true);
  assert.equal(harness.state.userData?.[BOB]?.prefs.secondSubtitleLanguage, "en");
  assert.equal(harness.state.userData?.[BOB]?.prefs.subtitleMenuPreferredOnly, false);
  assert.equal((await response.json() as { secondSubtitleLanguage: string }).secondSubtitleLanguage, "cs");

  const none = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { secondSubtitleLanguage: "none" },
  });
  assert.equal(none.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.secondSubtitleLanguage, "none");
  assert.equal((await none.json() as { secondSubtitleLanguage: string }).secondSubtitleLanguage, "none");
});

test("PATCH /api/settings refuses an unknown second subtitle language without writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.secondSubtitleLanguage = "cs";
  harness.state.userData![CAROL]!.prefs.subtitleMenuPreferredOnly = true;

  for (const secondSubtitleLanguage of ["klingon", 5]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "carol",
      body: { secondSubtitleLanguage },
    });

    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
    assert.equal(harness.state.userData?.[CAROL]?.prefs.secondSubtitleLanguage, "cs");
    assert.equal(harness.state.userData?.[CAROL]?.prefs.subtitleMenuPreferredOnly, true);
  }
});

test("GET /api/settings defaults the second audio language and a non-admin can change it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  delete (harness.state.userData![CAROL]!.prefs as Partial<UserPrefs>).secondAudioLanguage;

  const before = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as {
    secondAudioLanguage: string;
  };
  assert.equal(before.secondAudioLanguage, "en");

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { secondAudioLanguage: "cz" },
  });
  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.secondAudioLanguage, "cs");
  assert.equal(harness.state.userData?.[BOB]?.prefs.secondAudioLanguage, "en");
  assert.equal((await response.json() as { secondAudioLanguage: string }).secondAudioLanguage, "cs");
  assert.equal((await (await api(harness.base, "/api/settings", { user: "carol" })).json() as {
    secondAudioLanguage: string;
  }).secondAudioLanguage, "cs");

  const none = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { secondAudioLanguage: "none" },
  });
  assert.equal(none.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.secondAudioLanguage, "none");
  assert.equal((await none.json() as { secondAudioLanguage: string }).secondAudioLanguage, "none");
});

test("PATCH /api/settings refuses an unknown second audio language without writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.secondAudioLanguage = "cs";

  for (const secondAudioLanguage of ["klingon", 5]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "carol",
      body: { secondAudioLanguage },
    });

    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.invalidRequest");
    assert.equal(harness.state.userData?.[CAROL]?.prefs.secondAudioLanguage, "cs");
  }
});

test("resumeOpen defaults to the detail, stays with the caller and survives a backup", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const before = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as { resumeOpen: string };
  assert.equal(before.resumeOpen, "detail");

  const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { resumeOpen: "play" } });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { resumeOpen: string }).resumeOpen, "play");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.resumeOpen, "play");
  assert.equal(harness.state.userData?.[BOB]?.prefs.resumeOpen ?? "detail", "detail");

  await api(harness.base, "/api/settings", { method: "PATCH", user: "bob", body: { resumeOpen: "anything" } });
  assert.equal(harness.state.userData?.[BOB]?.prefs.resumeOpen, "detail");

  await api(harness.base, "/api/settings", { method: "PATCH", user: "ada", body: { resumeOpen: "play" } });
  const backup = await (await api(harness.base, "/api/settings/export", { user: "ada" })).json() as { settings: { resumeOpen: string } };
  assert.equal(backup.settings.resumeOpen, "play");
  const target = await mount();
  t.after(target.close);
  const restored = await api(target.base, "/api/settings/import", { method: "POST", user: "ada", body: backup });
  assert.equal(restored.status, 200);
  assert.equal(target.state.userData?.[ADA]?.prefs.resumeOpen, "play");
});

test("PATCH /api/settings stores a truthy hideSpoilers value as a boolean", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { hideSpoilers: "yes" },
  });

  assert.equal(response.status, 200);
  const stored = harness.state.userData?.[CAROL]?.prefs.hideSpoilers;
  assert.equal(typeof stored, "boolean");
  assert.equal(stored, true);
  const body = await response.json() as { hideSpoilers: unknown };
  assert.equal(typeof body.hideSpoilers, "boolean");
  assert.equal(body.hideSpoilers, true);
});

test("PATCH /api/settings stores subtitle styles on the caller only", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: {
      subtitleStyle: {
        size: 200,
        color: "yellow",
        textOpacity: 50,
        background: "box",
        backgroundOpacity: 100,
        edge: "outline",
        position: 20,
      },
      subtitleStyleHdr: { ...DEFAULT_SUBTITLE_STYLE, size: 125 },
    },
  });

  assert.equal(response.status, 200);
  const expected = {
    size: 200,
    color: "yellow",
    textOpacity: 50,
    background: "box",
    backgroundOpacity: 100,
    edge: "outline",
    position: 20,
  };
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs.subtitleStyle, expected);
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs.subtitleStyleHdr, {
    ...DEFAULT_SUBTITLE_STYLE,
    size: 125,
  });
  assert.equal(harness.state.userData?.[BOB]?.prefs.subtitleStyle, undefined);
  const body = await response.json() as { subtitleStyle?: unknown; subtitleStyleHdr?: unknown };
  assert.deepEqual(body.subtitleStyle, expected);
  assert.deepEqual(body.subtitleStyleHdr, { ...DEFAULT_SUBTITLE_STYLE, size: 125 });
});

test("PATCH /api/settings clears subtitle styles with null", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.subtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, size: 125 };
  harness.state.userData![CAROL]!.prefs.subtitleStyleHdr = { ...DEFAULT_SUBTITLE_STYLE, color: "grey" };

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { subtitleStyle: null, subtitleStyleHdr: null },
  });

  assert.equal(response.status, 200);
  assert.equal("subtitleStyle" in (harness.state.userData?.[CAROL]?.prefs ?? {}), false);
  assert.equal("subtitleStyleHdr" in (harness.state.userData?.[CAROL]?.prefs ?? {}), false);
});

test("PATCH /api/settings refuses a malformed subtitle style before writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.subtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, position: 5 };
  const writes = harness.writes();

  const complete = { ...DEFAULT_SUBTITLE_STYLE, color: "cyan" };
  for (const subtitleStyle of ["large", 200, [], { ...complete, size: 999 }, { size: 125 }, { ...complete, extra: 1 }]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "carol",
      body: { subtitleStyle, subtitleStyleHdr: complete },
    });
    assert.equal(response.status, 400, JSON.stringify(subtitleStyle));
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.subtitleStyleShape");
  }

  assert.equal(harness.writes(), writes);
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs.subtitleStyle, { ...DEFAULT_SUBTITLE_STYLE, position: 5 });
  assert.equal(harness.state.userData?.[CAROL]?.prefs.subtitleStyleHdr, undefined);
  assert.equal(harness.state.userData?.[BOB]?.prefs.subtitleStyle, undefined);
});

test("PATCH /api/settings writes nothing when the saved style and a repeated reset change nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const style = { ...DEFAULT_SUBTITLE_STYLE, color: "yellow" as const };
  harness.state.userData![CAROL]!.prefs.subtitleStyle = { ...style };
  const persisted = () => harness.writes() - harness.skipped();
  const before = persisted();

  const same = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { subtitleStyle: style } });
  assert.equal(same.status, 200);
  const reversed = Object.fromEntries(Object.entries(style).reverse());
  const sameReversed = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { subtitleStyle: reversed } });
  assert.equal(sameReversed.status, 200);
  const cleared = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { subtitleStyleHdr: null } });
  assert.equal(cleared.status, 200);
  assert.equal(persisted(), before);

  const changed = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { subtitleStyle: { ...style, size: 150 } } });
  assert.equal(changed.status, 200);
  assert.equal(persisted(), before + 1);
});

test("restoring a backup of the default look restores the default look", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const exported = await api(harness.base, "/api/settings/export", { user: "ada" });
  assert.equal(exported.status, 200);
  const backup = await exported.json() as { settings: { subtitleStyle?: unknown } };
  assert.deepEqual(backup.settings.subtitleStyle, DEFAULT_SUBTITLE_STYLE);
  harness.state.userData![ADA]!.prefs.subtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, color: "yellow" };
  harness.state.userData![ADA]!.prefs.subtitleStyleHdr = { ...DEFAULT_SUBTITLE_STYLE, textOpacity: 50 };

  const imported = await api(harness.base, "/api/settings/import", { method: "POST", user: "ada", body: backup });

  assert.equal(imported.status, 200);
  assert.equal("subtitleStyle" in (harness.state.userData?.[ADA]?.prefs ?? {}), false);
  assert.equal("subtitleStyleHdr" in (harness.state.userData?.[ADA]?.prefs ?? {}), false);
});

test("PATCH /api/settings sends an instance key to the instance and a personal key to the caller", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "bob",
    body: { concurrentDownloads: 5, tileSize: "large", homeTileShape: "poster", startView: "library" },
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.settings.concurrentDownloads, 5);
  assert.equal("tileSize" in harness.state.settings, false, "a personal key never reaches the instance half");
  assert.equal(harness.state.userData?.[BOB]?.prefs.tileSize, "large");
  assert.equal(harness.state.userData?.[BOB]?.prefs.homeTileShape, "poster");
  assert.equal(harness.state.userData?.[BOB]?.prefs.startView, "library");
  assert.equal(harness.state.userData?.[ADA]?.prefs.tileSize, "medium", "the other person keeps their value");
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.concurrentDownloads, 5);
  assert.equal(body.tileSize, "large");
  assert.equal(body.homeTileShape, "poster");
  assert.equal(body.startView, "library");
});

test("PATCH /api/settings keeps a known start page and coerces an unknown one to Home", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const catalog = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { startView: "catalog" } });
  assert.equal(catalog.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.startView, "catalog");
  assert.equal((await catalog.json() as Record<string, unknown>).startView, "catalog");

  const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { startView: "shelf" } });

  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.startView, "home");
  assert.equal((await response.json() as Record<string, unknown>).startView, "home");
});

test("PATCH /api/settings round trips the library shelf and coerces a value it does not know", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const set = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { libraryShelf: "episodes" } });
  assert.equal(set.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.libraryShelf, "episodes");
  assert.equal((await set.json() as Record<string, unknown>).libraryShelf, "episodes");

  const junk = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { libraryShelf: "nope" } });
  assert.equal(junk.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.libraryShelf, "resume");
  assert.equal((await junk.json() as Record<string, unknown>).libraryShelf, "resume");
});

test("PATCH /api/settings accepts rule sorts and falls back from an unknown one", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const rule = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "bob",
    body: { streamSort: `rule:${SOURCE_PROFILE_IDS.best}` },
  });
  assert.equal(rule.status, 200);
  assert.equal(harness.state.userData?.[BOB]?.prefs.streamSort, `rule:${SOURCE_PROFILE_IDS.best}`);
  assert.equal((await rule.json() as Record<string, unknown>).streamSort, `rule:${SOURCE_PROFILE_IDS.best}`);

  await api(harness.base, "/api/settings", { method: "PATCH", user: "bob", body: { streamSort: "bogus", concurrentDownloads: 99 } });
  assert.equal(harness.state.userData?.[BOB]?.prefs.streamSort, `rule:${SOURCE_PROFILE_IDS.balanced}`);
  assert.equal(harness.state.settings.concurrentDownloads, 8);

  await api(harness.base, "/api/settings", { method: "PATCH", user: "bob", body: { streamSort: "size-asc", concurrentDownloads: 0 } });
  assert.equal(harness.state.userData?.[BOB]?.prefs.streamSort, "size-asc");
  assert.equal(harness.state.settings.concurrentDownloads, 1);
});

test("legacy recommended settings read and store as the configured rule", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![BOB]!.prefs.defaultRulesProfileId = SOURCE_PROFILE_IDS.smaller;
  harness.state.userData![BOB]!.prefs.streamSort = "recommended";

  const read = await (await api(harness.base, "/api/settings", { user: "bob" })).json() as Record<string, unknown>;
  assert.equal(read.streamSort, `rule:${SOURCE_PROFILE_IDS.smaller}`);

  const posted = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "bob",
    body: { streamSort: "recommended" },
  });
  assert.equal(posted.status, 200);
  assert.equal(harness.state.userData?.[BOB]?.prefs.streamSort, `rule:${SOURCE_PROFILE_IDS.smaller}`);
  assert.equal((await posted.json() as Record<string, unknown>).streamSort, `rule:${SOURCE_PROFILE_IDS.smaller}`);

  harness.state.userData![BOB]!.prefs.defaultRulesProfileId = "deleted-rules-profile";
  harness.state.userData![BOB]!.prefs.streamSort = "recommended";
  const fallback = await (await api(harness.base, "/api/settings", { user: "bob" })).json() as Record<string, unknown>;
  assert.equal(fallback.streamSort, `rule:${SOURCE_PROFILE_IDS.balanced}`);
});

test("PATCH /api/settings sets and clears the away source order and rejects unavailable values", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const patch = (streamSortAway: unknown) => api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { streamSortAway },
  });

  const fixed = await patch("size-asc");
  assert.equal(fixed.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.streamSortAway, "size-asc");
  assert.equal((await fixed.json() as Record<string, unknown>).streamSortAway, "size-asc");

  const rule = await patch(`rule:${SOURCE_PROFILE_IDS.smaller}`);
  assert.equal(rule.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.streamSortAway, `rule:${SOURCE_PROFILE_IDS.smaller}`);
  assert.equal((await rule.json() as Record<string, unknown>).streamSortAway, `rule:${SOURCE_PROFILE_IDS.smaller}`);

  const cleared = await patch(null);
  assert.equal(cleared.status, 200);
  assert.equal("streamSortAway" in (harness.state.userData?.[CAROL]?.prefs ?? {}), false);
  assert.equal("streamSortAway" in (await cleared.json() as Record<string, unknown>), false);

  assert.equal((await patch("addon")).status, 200);
  const clearedEmpty = await patch("");
  assert.equal(clearedEmpty.status, 200);
  assert.equal("streamSortAway" in (harness.state.userData?.[CAROL]?.prefs ?? {}), false);
  assert.equal("streamSortAway" in (await clearedEmpty.json() as Record<string, unknown>), false);

  assert.equal((await patch("size-asc")).status, 200);
  for (const invalid of ["recommended", "rule:missing", 42, true]) {
    const response = await patch(invalid);
    assert.equal(response.status, 400, JSON.stringify(invalid));
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.streamSortAwayInvalid");
    assert.equal(harness.state.userData?.[CAROL]?.prefs.streamSortAway, "size-asc");
  }
});

test("GET /api/settings omits an away rule whose profile is gone", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.streamSortAway = "rule:deleted-profile";

  const body = await (await api(harness.base, "/api/settings", { user: "carol" })).json() as Record<string, unknown>;

  assert.equal("streamSortAway" in body, false);
});

test("an imported settings backup without an away order clears the stored one", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![ADA]!.prefs.streamSortAway = "size-asc";

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings",
      version: 2,
      settings: { streamSort: "addon" },
      addons: [],
      libraries: [],
    },
  });

  assert.equal(response.status, 200);
  assert.equal("streamSortAway" in (harness.state.userData?.[ADA]?.prefs ?? {}), false);
});

test("a backup with an addon that does not answer names its host, not its address, and changes nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const before = JSON.stringify(harness.state);

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings",
      version: 2,
      settings: { streamSort: "addon" },
      addons: ["one", "two"].map((name) => ({ manifestUrl: `http://127.0.0.1:1/${name}-secret/manifest.json`, role: "source", enabled: true })),
      libraries: [],
    },
  });

  const text = await response.text();
  assert.equal(response.status, 502, text);
  assert.equal((JSON.parse(text) as { messageKey?: string }).messageKey, "err.backupAddonLoad");
  assert.match(text, /could not be loaded: 127\.0\.0\.1:1\. Nothing/);
  assert.doesNotMatch(text, /secret/);
  assert.equal(JSON.stringify(harness.state), before);
});

test("an unreachable addon is left out of a restore only when asked, and an installed one keeps what it said", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const installed = sourceAddon("http://127.0.0.1:1/installed-secret/manifest.json");
  harness.state.addons.push(installed);
  const backup = (name: string) => ({
    format: "stremio-offline-settings",
    version: 2,
    settings: { streamSort: "addon" },
    addons: [
      { manifestUrl: installed.manifestUrl, role: "source", enabled: false },
      ...(name ? [{ manifestUrl: `http://127.0.0.1:1/${name}/manifest.json`, role: "source", enabled: true }] : []),
    ],
    libraries: [],
  });
  const restore = (path: string, body: unknown) => api(harness.base, path, { method: "POST", user: "ada", body });

  // The one that is installed never stands in the way.
  const known = await restore("/api/settings/import", backup(""));
  assert.equal(known.status, 200, await known.clone().text());
  assert.deepEqual(harness.state.addons.map(({ key, enabled, manifest }) => ({ key, enabled, name: manifest.name })),
    [{ key: installed.key, enabled: false, name: installed.manifest.name }]);

  // A new one does, until the person restoring says to go on without it.
  assert.equal((await restore("/api/settings/import", backup("gone"))).status, 502);
  const without = await restore("/api/settings/import?skipMissing=1", backup("gone"));
  assert.equal(without.status, 200, await without.clone().text());
  assert.deepEqual(harness.state.addons.map((addon) => addon.manifestUrl), [installed.manifestUrl]);
});

test("an exported away rule follows its profile's new id on import", async (t) => {
  const source = await mount();
  t.after(source.close);
  source.state.sourceProfiles!.push(storedVariant({ revision: 2 }));
  assert.equal((await api(source.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { streamSortAway: `rule:${PROFILE_ONE}` },
  })).status, 200);
  const backup = await (await api(source.base, "/api/settings/export", { user: "ada" })).json() as {
    settings: { streamSortAway?: string };
  };
  assert.equal(backup.settings.streamSortAway, `rule:${PROFILE_ONE}`);

  const target = await mount();
  t.after(target.close);
  target.state.sourceProfiles!.push(storedVariant());
  const response = await api(target.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backup,
  });

  assert.equal(response.status, 200);
  const imported = target.state.sourceProfiles?.find((profile) =>
    profile.id !== PROFILE_ONE && profile.revision === 2 && profile.template === "rules");
  assert.ok(imported, "the differing profile received a fresh id");
  assert.notEqual(imported.id, PROFILE_ONE);
  assert.equal(target.state.userData?.[ADA]?.prefs.streamSortAway, `rule:${imported.id}`);
});

test("POST /api/settings/import puts each key of a flat backup back on the side it belongs to", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings",
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: {
        concurrentDownloads: 3, secureMode: false, realDebridToken: "restored-token", tmdbApiKey: "",
        homeNetworks: ["100.101.0.0/16"],
        uiLanguage: "cs", audioLanguage: "cs", streamSort: "addon", tileSize: "large",
      },
      addons: [],
      libraries: [],
    },
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.settings.concurrentDownloads, 3);
  assert.equal(harness.state.settings.secureMode, false);
  assert.equal(harness.state.settings.realDebridToken, "restored-token");
  assert.deepEqual(harness.state.settings.homeNetworks, ["100.101.0.0/16"]);
  assert.equal("uiLanguage" in harness.state.settings, false, "a personal key never lands on the instance half");
  assert.equal("streamSort" in harness.state.settings, false);
  const prefs = harness.state.userData?.[ADA]?.prefs as Partial<UserPrefs>;
  assert.equal("homeNetworks" in prefs, false);
  assert.equal(prefs.uiLanguage, "cs");
  assert.equal(prefs.audioLanguage, "cs");
  assert.equal(prefs.streamSort, "addon");
  assert.equal(prefs.tileSize, "large");
  const body = await response.json() as { remapped: number; settings: Record<string, unknown> };
  assert.equal(body.remapped, 0);
  assert.equal(body.settings.uiLanguage, "cs");
});

test("settings import accepts a legacy recommended sort and a rule sort", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const backup = (streamSort: string) => ({
    format: "stremio-offline-settings",
    version: 2,
    settings: { streamSort, defaultRulesProfileId: SOURCE_PROFILE_IDS.best },
    addons: [],
    libraries: [],
  });

  assert.equal((await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backup("recommended"),
  })).status, 200);
  assert.equal(harness.state.userData?.[ADA]?.prefs.streamSort, `rule:${SOURCE_PROFILE_IDS.best}`);

  assert.equal((await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backup(`rule:${SOURCE_PROFILE_IDS.smaller}`),
  })).status, 200);
  assert.equal(harness.state.userData?.[ADA]?.prefs.streamSort, `rule:${SOURCE_PROFILE_IDS.smaller}`);
});

test("an import keeps the grants and the keys of the addons this instance already has", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  // `loadAddon` fetches the manifest for real, so the backup points at one this test serves.
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => { if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = originalFlag; });
  const manifests = createServer((req, res) => {
    const id = req.url === "/beta/manifest.json" ? "beta" : "alpha";
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ id, name: `Addon ${id}`, version: "1.0.0", resources: ["stream"], types: ["movie"], catalogs: [] }));
  });
  manifests.listen(0, "127.0.0.1");
  await once(manifests, "listening");
  t.after(() => new Promise<void>((resolve) => manifests.close(() => resolve())));
  const origin = `http://127.0.0.1:${(manifests.address() as AddressInfo).port}`;
  const alphaUrl = `${origin}/alpha/manifest.json`;
  const betaUrl = `${origin}/beta/manifest.json`;

  const kept = {
    key: "alpha-key", manifestUrl: alphaUrl, role: "both", enabled: true, globalSearch: true,
    addedAt: "2026-01-01T00:00:00.000Z", allowedUsers: [CAROL],
    manifest: { id: "alpha", name: "Addon alpha", version: "1.0.0", resources: ["stream"] },
    downloadSettings: { movie: { subfolder: "", layout: "flat" }, series: { subfolder: "", layout: "flat" } },
  };
  const dropped = { ...kept, key: "beta-key", manifestUrl: betaUrl, manifest: { id: "beta", name: "Addon beta", version: "1.0.0" } };
  harness.state.addons = [kept, dropped] as State["addons"];
  const stopped: Array<{ addonKey?: string }> = [];
  harness.onStopContent = (opts) => { stopped.push(opts); };

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings", version: 2, exportedAt: new Date().toISOString(),
      settings: { concurrentDownloads: 3 },
      addons: [{ manifestUrl: alphaUrl, role: "both", enabled: true, globalSearch: true, addedAt: "2026-01-01T00:00:00.000Z" }],
      libraries: [],
    },
  });
  assert.equal(response.status, 200);

  // A backup carries the instance's configuration, not its accounts: the ids in a grant list
  // belong to this install. Reloading the record must not quietly take every addon away from
  // every ordinary account -- including when the backup being imported is this instance's own.
  const [restored] = harness.state.addons;
  assert.equal(harness.state.addons.length, 1);
  assert.deepEqual(restored?.allowedUsers, [CAROL], "the import took the addon away from everyone it was granted to");
  assert.equal(restored?.key, "alpha-key", "the key a grant and a personal order both point at was replaced");
  // The addon the backup does not carry is gone for everybody, which no counter records.
  assert.deepEqual(stopped, [{ addonKey: "beta-key" }]);
});

test("an import answer uses the public addon view for secure artwork", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "settings-import-artwork-"));
  const proxy = new ImageProxy(directory);
  await proxy.load();
  t.after(async () => {
    await proxy.flush();
    await rm(directory, { recursive: true, force: true });
  });
  const harness = await mount({
    publicAddonView: (record) => withProxiedArtwork(publicAddon(record), proxy),
  });
  t.after(harness.close);
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => { if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = originalFlag; });
  const manifests = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({
        id: "artwork", name: "Artwork", version: "1.0.0", resources: ["stream"],
        types: ["movie"], catalogs: [], logo: "https://art.example/logo.png",
      }));
  });
  manifests.listen(0, "127.0.0.1");
  await once(manifests, "listening");
  t.after(() => new Promise<void>((resolve) => manifests.close(() => resolve())));
  const manifestUrl = `http://127.0.0.1:${(manifests.address() as AddressInfo).port}/manifest.json`;

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings", version: 2, exportedAt: new Date().toISOString(),
      settings: {}, addons: [{ manifestUrl, role: "source", enabled: true, globalSearch: true }], libraries: [],
    },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { addons: Array<{ manifest: { logo?: string } }> };
  assert.match(body.addons[0]!.manifest.logo!, /^\/api\/image\//);
});

test("an import sweeps a preserved addon key when its effective identity changes", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => { if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = originalFlag; });
  const manifests = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({
        id: "alpha",
        name: "Addon alpha",
        version: "2.0.0",
        resources: ["subtitles"],
        types: ["movie"],
        catalogs: [],
      }));
  });
  manifests.listen(0, "127.0.0.1");
  await once(manifests, "listening");
  t.after(() => new Promise<void>((resolve) => manifests.close(() => resolve())));
  const alphaUrl = `http://127.0.0.1:${(manifests.address() as AddressInfo).port}/alpha/manifest.json`;

  harness.state.addons = [{
    key: "alpha-key",
    manifestUrl: alphaUrl,
    role: "both",
    enabled: true,
    globalSearch: true,
    addedAt: "2026-01-01T00:00:00.000Z",
    allowedUsers: [CAROL],
    manifest: { id: "alpha", name: "Addon alpha", version: "1.0.0", resources: ["stream"] },
    downloadSettings: { movie: { subfolder: "", layout: "flat" }, series: { subfolder: "", layout: "flat" } },
  }] as State["addons"];
  const stopped: Array<{ addonKey?: string }> = [];
  harness.onStopContent = (opts) => { stopped.push(opts); };
  const importBackup = () => api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings",
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: { concurrentDownloads: 3 },
      addons: [{
        manifestUrl: alphaUrl,
        role: "both",
        enabled: true,
        globalSearch: true,
        addedAt: "2026-01-01T00:00:00.000Z",
      }],
      libraries: [],
    },
  });

  assert.equal((await importBackup()).status, 200);
  assert.equal(harness.state.addons[0]?.key, "alpha-key");
  assert.deepEqual(harness.state.addons[0]?.allowedUsers, [CAROL]);
  assert.deepEqual(stopped, [{ addonKey: "alpha-key" }]);

  stopped.length = 0;
  assert.equal((await importBackup()).status, 200);
  assert.deepEqual(stopped, [], "an unchanged identity pauses nothing");
});

test("an import carries the grant list the state holds when the write lands", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => { if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = originalFlag; });
  const manifests = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ id: "alpha", name: "Addon alpha", version: "1.0.0", resources: ["stream"], types: ["movie"], catalogs: [] }));
  });
  manifests.listen(0, "127.0.0.1");
  await once(manifests, "listening");
  t.after(() => new Promise<void>((resolve) => manifests.close(() => resolve())));
  const alphaUrl = `http://127.0.0.1:${(manifests.address() as AddressInfo).port}/alpha/manifest.json`;

  const kept = {
    key: "alpha-key", manifestUrl: alphaUrl, role: "both" as const, enabled: true, globalSearch: true,
    addedAt: "2026-01-01T00:00:00.000Z", allowedUsers: [CAROL],
    manifest: { id: "alpha", name: "Addon alpha", version: "1.0.0" },
    downloadSettings: { movie: { subfolder: "", layout: "flat" as const }, series: { subfolder: "", layout: "flat" as const } },
  };
  harness.state.addons = [kept] as State["addons"];
  harness.holdWrites();

  const importing = api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings", version: 2, exportedAt: new Date().toISOString(),
      settings: { concurrentDownloads: 3 },
      addons: [{ manifestUrl: alphaUrl, role: "both", enabled: true, globalSearch: true, addedAt: "2026-01-01T00:00:00.000Z" }],
      libraries: [],
    },
  });
  while (harness.pendingWrites() < 1) await new Promise((resolve) => setImmediate(resolve));
  // A grant edit lands while the manifest is being fetched and the import's write waits.
  harness.state.addons = [{ ...harness.state.addons[0]!, allowedUsers: [CAROL, BOB] }];
  harness.releaseWrites();

  assert.equal((await importing).status, 200);
  assert.deepEqual(harness.state.addons[0]!.allowedUsers, [CAROL, BOB], "the import wrote a grant list it read before the manifest was fetched");
});

test("PATCH /api/settings lets an ordinary user change only their own preferences", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { tileSize: "large", uiLanguage: "cs" },
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[CAROL]?.prefs.tileSize, "large");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.uiLanguage, "cs");
  assert.equal(harness.state.userData?.[ADA]?.prefs.tileSize, "medium", "the other people keep theirs");
  assert.equal("tileSize" in harness.state.settings, false, "a personal key never reaches the instance half");
});

test("PATCH /api/settings stores an offered download source profile and clears it with null", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.addons.push(sourceAddon());

  const stored = await api(harness.base, "/api/settings", {
    method: "PATCH", user: "ada", body: { downloadSourceProfile: SOURCE_PROFILE_IDS.balanced },
  });
  assert.equal(stored.status, 200);
  assert.equal(harness.state.userData?.[ADA]?.prefs.downloadSourceProfile, SOURCE_PROFILE_IDS.balanced);
  assert.equal((await stored.json() as Record<string, unknown>).downloadSourceProfile, SOURCE_PROFILE_IDS.balanced);
  const read = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.equal(read.downloadSourceProfile, SOURCE_PROFILE_IDS.balanced);

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH", user: "ada", body: { downloadSourceProfile: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal("downloadSourceProfile" in (harness.state.userData?.[ADA]?.prefs ?? {}), false);
  assert.equal("downloadSourceProfile" in (await cleared.json() as Record<string, unknown>), false);
});

test("PATCH /api/settings refuses an unavailable download source profile without changing the stored one", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.addons.push(sourceAddon());
  harness.state.userData![ADA]!.prefs.downloadSourceProfile = SOURCE_PROFILE_IDS.balanced;

  for (const downloadSourceProfile of [SOURCE_PROFILE_IDS.travel, "unknown-profile", 42]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH", user: "ada", body: { downloadSourceProfile },
    });
    assert.equal(response.status, 400, JSON.stringify(downloadSourceProfile));
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.sourceProfileUnavailable");
    assert.equal(harness.state.userData?.[ADA]?.prefs.downloadSourceProfile, SOURCE_PROFILE_IDS.balanced);
  }
});

test("PATCH /api/settings validates, stores and clears the follow source profile", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.addons.push(sourceAddon());

  const stored = await api(harness.base, "/api/settings", {
    method: "PATCH", user: "ada", body: { followSourceProfile: SOURCE_PROFILE_IDS.balanced },
  });
  assert.equal(stored.status, 200);
  assert.equal(harness.state.userData?.[ADA]?.prefs.followSourceProfile, SOURCE_PROFILE_IDS.balanced);

  for (const followSourceProfile of [SOURCE_PROFILE_IDS.travel, "unknown-profile", 42]) {
    const refused = await api(harness.base, "/api/settings", {
      method: "PATCH", user: "ada", body: { followSourceProfile },
    });
    assert.equal(refused.status, 400);
    assert.equal(await (refused.json() as Promise<{ messageKey?: string }>).then((body) => body.messageKey), "err.sourceProfileUnavailable");
    assert.equal(harness.state.userData?.[ADA]?.prefs.followSourceProfile, SOURCE_PROFILE_IDS.balanced);
  }

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH", user: "ada", body: { followSourceProfile: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal("followSourceProfile" in (harness.state.userData?.[ADA]?.prefs ?? {}), false);
});

test("PATCH /api/settings round trips the default rules profile and rejects a non-rules profile", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.sourceProfiles!.push({
    id: SOURCE_PROFILE_IDS.travel,
    revision: 1,
    template: "travel",
    parameters: {
      scope: { mode: "allAvailable" },
      providerOrder: { from: "viewer" },
      audioMode: "preferred",
      subtitleMode: "optional",
      heightPixels: { min: 720 },
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  const stored = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { defaultRulesProfileId: SOURCE_PROFILE_IDS.balanced },
  });
  assert.equal(stored.status, 200);
  assert.equal(harness.state.userData?.[ADA]?.prefs.defaultRulesProfileId, SOURCE_PROFILE_IDS.balanced);
  assert.equal((await stored.json() as Record<string, unknown>).defaultRulesProfileId, SOURCE_PROFILE_IDS.balanced);
  const read = await (await api(harness.base, "/api/settings", { user: "ada" })).json() as Record<string, unknown>;
  assert.equal(read.defaultRulesProfileId, SOURCE_PROFILE_IDS.balanced);

  for (const defaultRulesProfileId of [SOURCE_PROFILE_IDS.travel, "unknown-profile", 42]) {
    const response = await api(harness.base, "/api/settings", {
      method: "PATCH",
      user: "ada",
      body: { defaultRulesProfileId },
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.sourceProfileUnavailable");
    assert.equal(harness.state.userData?.[ADA]?.prefs.defaultRulesProfileId, SOURCE_PROFILE_IDS.balanced);
  }

  const cleared = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { defaultRulesProfileId: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal("defaultRulesProfileId" in (harness.state.userData?.[ADA]?.prefs ?? {}), false);
});

test("rule source order and the default rules profile travel in a settings backup", async (t) => {
  const source = await mount();
  t.after(source.close);
  await api(source.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: {
      defaultRulesProfileId: SOURCE_PROFILE_IDS.balanced,
      streamSort: `rule:${SOURCE_PROFILE_IDS.best}`,
    },
  });

  const backup = await (await api(source.base, "/api/settings/export", { user: "ada" })).json() as {
    settings: { defaultRulesProfileId?: string; streamSort: string };
  };
  assert.equal(backup.settings.defaultRulesProfileId, SOURCE_PROFILE_IDS.balanced);
  assert.equal(backup.settings.streamSort, `rule:${SOURCE_PROFILE_IDS.best}`);

  const restored = await mount();
  t.after(restored.close);
  assert.equal((await api(restored.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backup,
  })).status, 200);
  assert.equal(restored.state.userData?.[ADA]?.prefs.defaultRulesProfileId, SOURCE_PROFILE_IDS.balanced);
  assert.equal(restored.state.userData?.[ADA]?.prefs.streamSort, `rule:${SOURCE_PROFILE_IDS.best}`);
});

test("GET /api/settings keeps each account's download source profile private", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.addons.push(sourceAddon());
  await api(harness.base, "/api/settings", {
    method: "PATCH", user: "ada", body: { downloadSourceProfile: SOURCE_PROFILE_IDS.balanced },
  });

  const bob = await (await api(harness.base, "/api/settings", { user: "bob" })).json() as Record<string, unknown>;

  assert.equal("downloadSourceProfile" in bob, false);
});

test("exported download and follow source profiles survive import only while offered", async (t) => {
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => { if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = originalFlag; });
  const manifests = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ id: "source", name: "Source", version: "1.0.0", resources: ["stream"], types: ["movie"], catalogs: [] }));
  });
  manifests.listen(0, "127.0.0.1");
  await once(manifests, "listening");
  t.after(() => new Promise<void>((resolve) => manifests.close(() => resolve())));
  const manifestUrl = `http://127.0.0.1:${(manifests.address() as AddressInfo).port}/manifest.json`;

  const source = await mount();
  t.after(source.close);
  source.state.addons.push(sourceAddon(manifestUrl));
  await api(source.base, "/api/settings", {
    method: "PATCH", user: "ada", body: { downloadSourceProfile: SOURCE_PROFILE_IDS.balanced },
  });
  await api(source.base, "/api/settings", {
    method: "PATCH", user: "ada", body: { followSourceProfile: SOURCE_PROFILE_IDS.balanced },
  });
  const backup = await (await api(source.base, "/api/settings/export", { user: "ada" })).json() as {
    settings: { downloadSourceProfile?: string; followSourceProfile?: string };
  };
  assert.equal(backup.settings.downloadSourceProfile, SOURCE_PROFILE_IDS.balanced);
  assert.equal(backup.settings.followSourceProfile, SOURCE_PROFILE_IDS.balanced);

  const valid = await mount();
  t.after(valid.close);
  assert.equal((await api(valid.base, "/api/settings/import", { method: "POST", user: "ada", body: backup })).status, 200);
  assert.equal(valid.state.userData?.[ADA]?.prefs.downloadSourceProfile, SOURCE_PROFILE_IDS.balanced);
  assert.equal(valid.state.userData?.[ADA]?.prefs.followSourceProfile, SOURCE_PROFILE_IDS.balanced);

  const unknownBackup = structuredClone(backup);
  unknownBackup.settings.downloadSourceProfile = "unknown-profile";
  unknownBackup.settings.followSourceProfile = "unknown-profile";
  const unknown = await mount();
  t.after(unknown.close);
  assert.equal((await api(unknown.base, "/api/settings/import", { method: "POST", user: "ada", body: unknownBackup })).status, 200);
  assert.equal("downloadSourceProfile" in (unknown.state.userData?.[ADA]?.prefs ?? {}), false);
  assert.equal("followSourceProfile" in (unknown.state.userData?.[ADA]?.prefs ?? {}), false);
});

test("a version 4 export and import preserves variant definitions and tombstones", async (t) => {
  const source = await mount();
  t.after(source.close);
  const profile = storedVariant({
    revision: 3,
    parameters: { ...RULE_PRESETS[0]!.rules, resolution: { min: 720, max: 2160 } },
  });
  source.state.sourceProfiles!.push(profile);
  source.state.deletedSourceProfileIds = [PROFILE_TWO];

  const backup = await (await api(source.base, "/api/settings/export", { user: "ada" })).json() as {
    version: number;
    sourceProfiles: { profiles: StoredSourceProfile[]; deletedIds: string[] };
  };
  assert.equal(backup.version, 4);
  assert.ok(backup.sourceProfiles.profiles.some((candidate) => candidate.id === profile.id));
  assert.deepEqual(backup.sourceProfiles.deletedIds, [PROFILE_TWO]);

  const target = await mount();
  t.after(target.close);
  const response = await api(target.base, "/api/settings/import", { method: "POST", user: "ada", body: backup });
  assert.equal(response.status, 200);
  const imported = target.state.sourceProfiles?.find((candidate) => candidate.id === profile.id);
  assert.equal(imported?.revision, 3);
  assert.deepEqual(imported?.parameters, profile.parameters);
  assert.ok(target.state.deletedSourceProfileIds?.includes(PROFILE_TWO));
});

test("an imported variant with a differing local ID collision gets a fresh ID and the admin default follows it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await sourceManifestUrl(t);
  const local = storedVariant();
  harness.state.sourceProfiles!.push(local);
  harness.state.userData![ADA]!.prefs.downloadSourceProfile = PROFILE_ONE;
  const imported = storedVariant({
    parameters: { ...RULE_PRESETS[0]!.rules, resolution: { min: 720, max: 2160 } },
  });

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: sourceProfilesBackup([imported], [], {
      settings: { downloadSourceProfile: PROFILE_ONE },
      addons: [backupSourceAddon(manifestUrl)],
    }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(harness.state.sourceProfiles?.find((candidate) => candidate.id === PROFILE_ONE), local);
  const restored = harness.state.sourceProfiles?.find((candidate) =>
    candidate.id !== PROFILE_ONE && candidate.name?.startsWith(local.name ?? "") && candidate.revision === imported.revision);
  assert.ok(restored);
  assert.notEqual(restored.id, imported.id);
  assert.deepEqual(restored.parameters, imported.parameters);
  assert.equal(harness.state.userData?.[ADA]?.prefs.downloadSourceProfile, restored.id);
  const summary = await response.json() as { sourceProfiles: { imported: number; reused: number } };
  assert.equal(summary.sourceProfiles.imported, 1);
  assert.equal(summary.sourceProfiles.reused, 0);
});

test("a backup ID in the local tombstones gets a fresh ID and leaves the tombstone in place", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await sourceManifestUrl(t);
  harness.state.deletedSourceProfileIds = [PROFILE_ONE];
  harness.state.userData![ADA]!.prefs.downloadSourceProfile = PROFILE_ONE;

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: sourceProfilesBackup([storedVariant()], [], {
      settings: { downloadSourceProfile: PROFILE_ONE },
      addons: [backupSourceAddon(manifestUrl)],
    }),
  });
  assert.equal(response.status, 200);
  assert.ok(harness.state.deletedSourceProfileIds?.includes(PROFILE_ONE));
  const restored = harness.state.sourceProfiles?.find((candidate) => candidate.name === "Small files" && candidate.id !== PROFILE_ONE);
  assert.ok(restored);
  assert.equal(harness.state.userData?.[ADA]?.prefs.downloadSourceProfile, restored.id);
});

test("an identical imported variant reuses the local profile and is counted as reused", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.sourceProfiles!.push(storedVariant());

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: sourceProfilesBackup([storedVariant()]),
  });
  assert.equal(response.status, 200);
  assert.equal(harness.state.sourceProfiles?.filter((candidate) => candidate.id === PROFILE_ONE).length, 1);
  const summary = await response.json() as { sourceProfiles: { imported: number; reused: number } };
  assert.equal(summary.sourceProfiles.imported, 0);
  assert.equal(summary.sourceProfiles.reused, 1);
});

test("a differing imported preset becomes a named local profile and the admin default follows it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await sourceManifestUrl(t);
  const builtIn = harness.state.sourceProfiles!.find((profile) => profile.id === SOURCE_PROFILE_IDS.balanced)!;
  const imported: StoredSourceProfile = {
    ...builtIn,
    revision: 2,
    parameters: { ...RULE_PRESETS[0]!.rules, resolution: { min: 720, max: 2160 } },
  };

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: sourceProfilesBackup([imported], [], {
      settings: { downloadSourceProfile: SOURCE_PROFILE_IDS.balanced },
      addons: [backupSourceAddon(manifestUrl)],
    }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(harness.state.sourceProfiles?.find((profile) => profile.id === SOURCE_PROFILE_IDS.balanced), builtIn);
  const variant = harness.state.sourceProfiles?.find((profile) =>
    profile.id !== SOURCE_PROFILE_IDS.balanced && profile.name === "Download rules (imported)");
  assert.ok(variant);
  assert.equal(variant.nameKey, undefined);
  assert.equal(variant.revision, 2);
  assert.deepEqual(variant.parameters, imported.parameters);
  assert.equal(harness.state.userData?.[ADA]?.prefs.downloadSourceProfile, variant.id);
});

test("two imported variants with the same name get distinct stored names", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const first = storedVariant({ id: PROFILE_ONE, name: "Same name" });
  const second = storedVariant({ id: PROFILE_TWO, name: "Same name" });

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: sourceProfilesBackup([first, second]),
  });
  assert.equal(response.status, 200);
  const names = harness.state.sourceProfiles
    ?.filter((profile) => profile.id === PROFILE_ONE || profile.id === PROFILE_TWO)
    .map((profile) => profile.name);
  assert.deepEqual(names, ["Same name", "Same name (imported)"]);
  const summary = await response.json() as { sourceProfiles: { renamed: number } };
  assert.equal(summary.sourceProfiles.renamed, 1);
});

test("an imported selected scope with no installed addons is dormant and named in the answer", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const dormant = storedVariant({
    name: "Locked to an addon",
    parameters: {
      ...RULE_PRESETS[0]!.rules,
      addons: { scope: { selected: ["missing-addon"] }, order: "viewer" },
    },
  });

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: sourceProfilesBackup([dormant]),
  });
  assert.equal(response.status, 200);
  assert.equal(harness.state.sourceProfiles?.some((candidate) => candidate.id === dormant.id), false);
  const summary = await response.json() as { sourceProfiles: { imported: number; dormant: string[] } };
  assert.deepEqual(summary.sourceProfiles.dormant, ["Locked to an addon"]);
  assert.equal(summary.sourceProfiles.imported, 0);
});

test("an imported rules profile keeps local and remote library keys without installed addons", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const libraryBound = storedVariant({
    id: PROFILE_TWO,
    parameters: {
      ...RULE_PRESETS[0]!.rules,
      addons: {
        scope: { selected: ["local", "remote:missing-library"] },
        order: { explicit: ["remote:missing-library", "local"] },
      },
    },
  });

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: sourceProfilesBackup([libraryBound]),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    harness.state.sourceProfiles?.find((candidate) => candidate.id === PROFILE_TWO)?.parameters,
    libraryBound.parameters,
  );
  const summary = await response.json() as { sourceProfiles: { imported: number; dormant: string[] } };
  assert.equal(summary.sourceProfiles.imported, 1);
  assert.deepEqual(summary.sourceProfiles.dormant, []);
});

test("a version 3 import leaves the source profile catalogue and tombstones untouched", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.sourceProfiles!.push(storedVariant());
  harness.state.deletedSourceProfileIds = [PROFILE_TWO];
  const profiles = structuredClone(harness.state.sourceProfiles);
  const tombstones = structuredClone(harness.state.deletedSourceProfileIds);

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backupFile(),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(harness.state.sourceProfiles, profiles);
  assert.deepEqual(harness.state.deletedSourceProfileIds, tombstones);
});

test("another user's dangling profile default is cleared while a surviving default is kept", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.downloadSourceProfile = PROFILE_THREE;
  harness.state.userData![BOB]!.prefs.downloadSourceProfile = SOURCE_PROFILE_IDS.balanced;

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: sourceProfilesBackup(),
  });
  assert.equal(response.status, 200);
  assert.equal("downloadSourceProfile" in (harness.state.userData?.[CAROL]?.prefs ?? {}), false);
  assert.equal(harness.state.userData?.[BOB]?.prefs.downloadSourceProfile, SOURCE_PROFILE_IDS.balanced);
});

test("PATCH /api/settings refuses an ordinary user an instance key and writes nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const settingsBefore = { ...harness.state.settings };
  const prefsBefore = { ...harness.state.userData?.[CAROL]?.prefs } as Partial<UserPrefs>;

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { concurrentDownloads: 5 },
  });

  assert.equal(response.status, 403);
  const body = await response.json() as { messageKey?: string };
  assert.equal(body.messageKey, "err.notAllowed");
  assert.deepEqual(harness.state.settings, settingsBefore, "the instance half is untouched");
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs, prefsBefore);
});

test("PATCH /api/settings refuses a body that mixes the halves as a whole", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const settingsBefore = { ...harness.state.settings };
  const prefsBefore = { ...harness.state.userData?.[CAROL]?.prefs } as Partial<UserPrefs>;

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { tileSize: "large", concurrentDownloads: 5 },
  });

  assert.equal(response.status, 403);
  const body = await response.json() as { messageKey?: string };
  assert.equal(body.messageKey, "err.notAllowed");
  assert.deepEqual(harness.state.settings, settingsBefore, "the instance key is not written");
  assert.equal(harness.state.userData?.[CAROL]?.prefs.tileSize, prefsBefore.tileSize, "the personal key is not applied either");
});

test("PATCH /api/settings refuses a malformed Home layout with 400 and writes nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const before = { ...harness.state.userData?.[CAROL]?.prefs } as Partial<UserPrefs>;

  const bodies = ["nope", {}, { order: "resume" }, { order: [1], hidden: [], feeds: [] }, { order: [], hidden: [], feeds: ["x", 2] }];
  for (const homeLayout of bodies) {
    const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { homeLayout } });
    assert.equal(response.status, 400, `refused for ${JSON.stringify(homeLayout)}`);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.homeLayoutShape");
  }
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs, before);
});

const backupFile = (over: Record<string, unknown> = {}) => ({
  format: "stremio-offline-settings", version: 3, exportedAt: "2026-01-01T00:00:00.000Z",
  settings: { concurrentDownloads: 3 }, addons: [], libraries: [],
  mediaServers: {
    version: 1,
    connections: [{ id: `mconn_${"1".repeat(32)}`, provider: "jellyfin", name: "Home", baseUrl: "https://media.example", allowLan: false, allowLoopback: false, serverId: "server-1", accountId: "account-1" }],
    libraries: [{ id: `rlib_${"2".repeat(32)}`, connectionId: `mconn_${"1".repeat(32)}`, remoteId: "remote-1", name: "Films", type: "movie", order: 0, showOnHome: true, showInContinueWatching: true }],
  },
  ...over,
});

test("subtitle styles survive a settings backup round trip", async (t) => {
  const source = await mount();
  t.after(source.close);
  const subtitleStyle = {
    size: 150,
    color: "green",
    textOpacity: 75,
    background: "line",
    backgroundOpacity: 50,
    edge: "none",
    position: 10,
  } as const;
  const subtitleStyleHdr = {
    ...subtitleStyle,
    color: "grey",
    textOpacity: 50,
  } as const;
  const saved = await api(source.base, "/api/settings", {
    method: "PATCH",
    user: "ada",
    body: { subtitleStyle, subtitleStyleHdr },
  });
  assert.equal(saved.status, 200);
  const backup = await (await api(source.base, "/api/settings/export", { user: "ada" })).json() as {
    settings: { subtitleStyle?: unknown; subtitleStyleHdr?: unknown };
  };
  assert.deepEqual(backup.settings.subtitleStyle, subtitleStyle);
  assert.deepEqual(backup.settings.subtitleStyleHdr, subtitleStyleHdr);

  const target = await mount();
  t.after(target.close);
  const imported = await api(target.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backup,
  });
  assert.equal(imported.status, 200);
  assert.deepEqual(target.state.userData?.[ADA]?.prefs.subtitleStyle, subtitleStyle);
  assert.deepEqual(target.state.userData?.[ADA]?.prefs.subtitleStyleHdr, subtitleStyleHdr);
});

test("a backup with an SDR subtitle style and no HDR style clears the imported account's HDR style", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![ADA]!.prefs.subtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, size: 75 };
  harness.state.userData![ADA]!.prefs.subtitleStyleHdr = { ...DEFAULT_SUBTITLE_STYLE, color: "grey" };
  const subtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, size: 200, position: 20 };

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backupFile({ settings: { concurrentDownloads: 3, subtitleStyle } }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(harness.state.userData?.[ADA]?.prefs.subtitleStyle, subtitleStyle);
  assert.equal(harness.state.userData?.[ADA]?.prefs.subtitleStyleHdr, undefined);
});

test("a backup with only an HDR subtitle style clears the imported account's SDR style", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![ADA]!.prefs.subtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, size: 75 };
  const subtitleStyleHdr = { ...DEFAULT_SUBTITLE_STYLE, textOpacity: 75 as const };

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backupFile({ settings: { concurrentDownloads: 3, subtitleStyleHdr } }),
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.userData?.[ADA]?.prefs.subtitleStyle, undefined);
  assert.deepEqual(harness.state.userData?.[ADA]?.prefs.subtitleStyleHdr, subtitleStyleHdr);
});

test("an older backup with neither subtitle style leaves both account styles in place", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const subtitleStyle = { ...DEFAULT_SUBTITLE_STYLE, size: 125 };
  const subtitleStyleHdr = { ...DEFAULT_SUBTITLE_STYLE, color: "yellow" };
  harness.state.userData![ADA]!.prefs.subtitleStyle = subtitleStyle;
  harness.state.userData![ADA]!.prefs.subtitleStyleHdr = subtitleStyleHdr;

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: backupFile({ settings: { concurrentDownloads: 3 } }),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(harness.state.userData?.[ADA]?.prefs.subtitleStyle, subtitleStyle);
  assert.deepEqual(harness.state.userData?.[ADA]?.prefs.subtitleStyleHdr, subtitleStyleHdr);
});

const PROFILE_ONE = "00000000-0000-4000-8000-000000000101";
const PROFILE_TWO = "00000000-0000-4000-8000-000000000102";
const PROFILE_THREE = "00000000-0000-4000-8000-000000000103";
const storedVariant = (over: Partial<StoredSourceProfile> = {}): StoredSourceProfile => ({
  id: PROFILE_ONE,
  revision: 1,
  template: "rules",
  name: "Small files",
  parameters: RULE_PRESETS[0]!.rules,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});
const sourceProfilesBackup = (
  profiles: StoredSourceProfile[] = [],
  deletedIds: string[] = [],
  over: Record<string, unknown> = {},
) => backupFile({
  version: 4,
  sourceProfiles: { profiles, deletedIds },
  ...over,
});

const sourceManifestUrl = async (t: TestContext) => {
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => { if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS; else process.env.ALLOW_PRIVATE_ADDONS = originalFlag; });
  const manifests = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ id: "source", name: "Source", version: "1.0.0", resources: ["stream"], types: ["movie"], catalogs: [] }));
  });
  manifests.listen(0, "127.0.0.1");
  await once(manifests, "listening");
  t.after(() => new Promise<void>((resolve) => manifests.close(() => resolve())));
  return `http://127.0.0.1:${(manifests.address() as AddressInfo).port}/manifest.json`;
};

const backupSourceAddon = (manifestUrl: string) => ({
  manifestUrl,
  role: "source",
  enabled: true,
  globalSearch: true,
  addedAt: "2026-01-01T00:00:00.000Z",
});

test("GET /api/settings/export is the administrator's file and carries metadata only", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  assert.equal((await api(harness.base, "/api/settings/export", { user: "carol" })).status, 403);
  const response = await api(harness.base, "/api/settings/export", { user: "ada" });
  assert.equal(response.status, 200);
  const body = await response.json() as { version: number; mediaServers: { connections: Array<Record<string, unknown>>; libraries: Array<Record<string, unknown>> } };
  assert.equal(body.version, 4);
  assert.equal(body.mediaServers.connections.length, 1);
  assert.equal(body.mediaServers.libraries.length, 1);
  assert.equal(JSON.stringify(body.mediaServers).includes("secretRef"), false, "no credential reaches the file");
});

test("POST /api/settings/import replaces the remote configuration in the same write", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.mediaConnections = [{
    id: `mconn_${"9".repeat(32)}`, provider: "jellyfin", name: "Old", baseUrl: "https://old.example",
    allowLan: false, allowLoopback: false, serverId: "server-9", accountId: "account-9", enabled: true, generation: 2,
    secretRef: `msecret_${"8".repeat(32)}`, addedAt: "2026-01-01T00:00:00.000Z",
  }];

  const writes = harness.writes();
  const response = await api(harness.base, "/api/settings/import", { method: "POST", user: "ada", body: backupFile() });
  assert.equal(response.status, 200);
  assert.equal(harness.writes() - writes, 1, "the settings and the remote configuration landed in one write");
  assert.equal(harness.state.settings.concurrentDownloads, 3);
  const [restored] = harness.state.mediaConnections ?? [];
  assert.equal(restored!.serverId, "server-1");
  assert.equal(restored!.enabled, false, "a restored connection asks for a sign-in");
  assert.equal(restored!.secretRef, undefined, "and never carries a credential");
  const [restoredLibrary] = harness.state.remoteLibraries ?? [];
  assert.equal(restoredLibrary!.connectionId, restored!.id);
  assert.deepEqual(restoredLibrary!.allowedUsers, [], "and never carries a grant");
});

test("a version 1 or 2 import leaves the remote configuration exactly as it is", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const connection = {
    id: `mconn_${"9".repeat(32)}`, provider: "jellyfin" as const, name: "Old", baseUrl: "https://old.example",
    allowLan: false, allowLoopback: false, serverId: "server-9", accountId: "account-9", enabled: true, generation: 2,
    secretRef: `msecret_${"8".repeat(32)}`, addedAt: "2026-01-01T00:00:00.000Z",
  };
  harness.state.mediaConnections = [connection];
  for (const version of [1, 2]) {
    const response = await api(harness.base, "/api/settings/import", {
      method: "POST", user: "ada",
      body: { format: "stremio-offline-settings", version, settings: { concurrentDownloads: 4 }, addons: [], libraries: [] },
    });
    assert.equal(response.status, 200, `version ${version}`);
    assert.deepEqual(harness.state.mediaConnections, [connection], `version ${version} left the remote configuration alone`);
  }
});

test("an import whose media-server half does not stand on its own is refused before anything is written", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const connection = {
    id: `mconn_${"9".repeat(32)}`, provider: "jellyfin" as const, name: "Old", baseUrl: "https://old.example",
    allowLan: false, allowLoopback: false, serverId: "server-9", accountId: "account-9", enabled: true, generation: 0,
    addedAt: "2026-01-01T00:00:00.000Z",
  };
  harness.state.mediaConnections = [connection];
  const before = harness.state.settings.concurrentDownloads;
  for (const mediaServers of [
    undefined,
    { version: 2, connections: [], libraries: [] },
    { version: 1, connections: [], libraries: [{ id: `rlib_${"2".repeat(32)}`, connectionId: `mconn_${"1".repeat(32)}`, remoteId: "r", name: "Films", type: "movie", order: 0, showOnHome: true, showInContinueWatching: true }] },
  ]) {
    const writes = harness.writes();
    const response = await api(harness.base, "/api/settings/import", { method: "POST", user: "ada", body: backupFile({ mediaServers }) });
    assert.equal(response.status, 400, JSON.stringify(mediaServers));
    assert.equal(harness.writes(), writes, "a file that does not stand on its own writes nothing");
  }
  assert.equal(harness.state.settings.concurrentDownloads, before);
  assert.deepEqual(harness.state.mediaConnections, [connection]);
});

test("PATCH /api/settings stores a Home layout and drops a feed the caller may not use", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.addons.push(
    { key: "mine", manifestUrl: "https://mine/manifest.json", role: "catalog", enabled: true, globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [CAROL], manifest: { id: "mine", name: "Mine", version: "1", catalogs: [{ type: "movie", id: "top" }] } } as unknown as AddonRecord,
    { key: "theirs", manifestUrl: "https://theirs/manifest.json", role: "catalog", enabled: false, globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [CAROL], manifest: { id: "theirs", name: "Theirs", version: "1", catalogs: [{ type: "movie", id: "top" }] } } as unknown as AddonRecord,
  );
  const mine = homeFeedSelectionKey("mine", "movie", "top");
  const disabled = homeFeedSelectionKey("theirs", "movie", "top");

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH", user: "carol",
    body: { homeLayout: { order: ["resume"], hidden: ["recent"], feeds: [mine, disabled, "junk"] } },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs.homeLayout, { order: ["resume"], hidden: ["recent"], feeds: [mine] },
    "a disabled addon's feed and a malformed key are dropped");
});

test("PATCH /api/settings filters the Home spotlight, keeps it on omission and clears it on reset", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const saved = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: {
      homeLayout: {
        order: ["resume"], hidden: [], feeds: [],
        spotlight: ["resume", "confirm", "unknown", "resume", "list:lst_000000000001", "favorites", "recent"],
      },
    },
  });
  assert.equal(saved.status, 200);
  const first = harness.state.userData?.[CAROL]?.prefs.homeLayout as HomeLayout | undefined;
  // A pinned list is shown on Home too; /api/home decides whether the account sees it.
  assert.deepEqual(first?.spotlight, ["resume", "list:lst_000000000001", "favorites"]);
  assert.equal(first?.spotlight?.length, HOME_SPOTLIGHT_LIMIT);

  const omitted = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { homeLayout: { order: ["resume", "favorites"], hidden: [], feeds: [] } },
  });
  assert.equal(omitted.status, 200);
  assert.deepEqual((harness.state.userData?.[CAROL]?.prefs.homeLayout as HomeLayout | undefined)?.spotlight,
    ["resume", "list:lst_000000000001", "favorites"]);

  const reset = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { homeLayout: null } });
  assert.equal(reset.status, 200);
  assert.equal("homeLayout" in (harness.state.userData?.[CAROL]?.prefs ?? {}), false);
});

test("PATCH /api/settings clears the Home layout with null", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.homeLayout = { order: ["resume"], hidden: [], feeds: [] };

  const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { homeLayout: null } });

  assert.equal(response.status, 200);
  assert.equal("homeLayout" in (harness.state.userData?.[CAROL]?.prefs ?? {}), false);
});

test("PATCH /api/settings with a null Home layout resets the arrangement but keeps the filters", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const kept = {
    id: "filter01", name: "Comedies", type: "movie" as const, libraries: [], genres: ["comedy"],
    watched: "unseen" as const, sort: "random" as const,
  };
  harness.state.userData![CAROL]!.prefs.homeLayout = {
    order: ["filter:filter01", "resume"], hidden: ["recent"], feeds: ["x"], filters: [kept], spotlight: ["resume", "recent"],
  };

  const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { homeLayout: null } });

  assert.equal(response.status, 200);
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs.homeLayout, { order: [], hidden: [], feeds: [], filters: [kept] });
});

test("PATCH /api/settings keeps only the row ids the account can arrange, deduplicated", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.addons.push(
    { key: "mine", manifestUrl: "https://mine/manifest.json", role: "catalog", enabled: true, globalSearch: true, showOnHome: true, addedAt: "", allowedUsers: [CAROL], manifest: { id: "mine", name: "Mine", version: "1", catalogs: [{ type: "movie", id: "top" }] } } as unknown as AddonRecord,
  );
  const mine = homeCatalogRowId("mine", "movie", "top");

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH", user: "carol",
    body: { homeLayout: { order: ["resume", "resume", "confirm", mine, "catalog:junk:nope:x"], hidden: ["recent", "recent", "nonsense"], feeds: [] } },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs.homeLayout,
    { order: ["resume", mine], hidden: ["recent"], feeds: [] },
    "duplicates collapse and a row the account cannot arrange is dropped");
});

test("PATCH /api/settings refuses a Home layout beyond the caps and writes nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const before = { ...harness.state.userData?.[CAROL]?.prefs } as Partial<UserPrefs>;

  const rows = Array.from({ length: 201 }, (_, index) => `row-${index}`);
  const feeds = Array.from({ length: 51 }, (_, index) => homeFeedSelectionKey("addon", "movie", `id-${index}`));
  const bodies = [
    { order: rows, hidden: [], feeds: [] },
    { order: [], hidden: rows, feeds: [] },
    { order: [], hidden: [], feeds },
  ];
  for (const homeLayout of bodies) {
    const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { homeLayout } });
    assert.equal(response.status, 400, `refused for ${JSON.stringify(homeLayout).slice(0, 40)}`);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.homeLayoutShape");
  }
  assert.deepEqual(harness.state.userData?.[CAROL]?.prefs, before);
});

test("PATCH /api/settings keeps existing filter ids and assigns server ids to new rows", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const existing = {
    id: "existing01",
    name: "Old row",
    type: "movie",
    libraries: ["lib_00000001"],
    genres: ["comedy"],
    watched: "any",
    maxMinutes: 120,
    yearFrom: 1990,
    yearTo: 2020,
    sort: "year",
  };
  const added = {
    name: "  Unseen dramas  ",
    type: "series",
    libraries: [],
    genres: ["drama", "comedy"],
    watched: "unseen",
    yearFrom: 2000,
    sort: "random",
  };

  const response = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { homeLayout: { order: [homeFilterRowId(existing.id)], hidden: [], feeds: [], filters: [existing, added] } },
  });

  assert.equal(response.status, 200);
  const layout = harness.state.userData?.[CAROL]?.prefs.homeLayout as HomeLayout | undefined;
  const filters = layout?.filters;
  assert.equal(filters?.length, 2);
  assert.deepEqual(filters?.[0], existing);
  assert.match(filters?.[1]?.id ?? "", /^[a-z0-9]{12}$/);
  assert.deepEqual(filters?.[1], {
    id: filters?.[1]?.id,
    name: "Unseen dramas",
    type: "series",
    libraries: [],
    genres: ["comedy", "drama"],
    watched: "unseen",
    yearFrom: 2000,
    sort: "random",
  });
  assert.deepEqual(layout?.order, [homeFilterRowId(existing.id)]);

  const kept = await api(harness.base, "/api/settings", {
    method: "PATCH",
    user: "carol",
    body: { homeLayout: { order: layout?.order, hidden: [], feeds: [] } },
  });
  assert.equal(kept.status, 200);
  assert.deepEqual((harness.state.userData![CAROL]!.prefs.homeLayout as HomeLayout).filters, filters);
});

test("PATCH /api/settings refuses invalid or over-limit filters without writing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.userData![CAROL]!.prefs.homeLayout = { order: [], hidden: [], feeds: [], filters: [] };
  const before = structuredClone(harness.state.userData![CAROL]!.prefs.homeLayout);
  const valid = {
    name: "Comedies",
    type: "movie",
    libraries: [],
    genres: ["comedy"],
    watched: "any",
    sort: "added",
  };
  const bodies = [
    { order: [], hidden: [], feeds: [], filters: {} },
    { order: [], hidden: [], feeds: [], filters: [{ ...valid, name: "" }] },
    { order: [], hidden: [], feeds: [], filters: Array.from({ length: HOME_FILTER_LIMIT + 1 }, (_, index) => ({ ...valid, name: `Row ${index}` })) },
  ];

  for (const homeLayout of bodies) {
    const response = await api(harness.base, "/api/settings", { method: "PATCH", user: "carol", body: { homeLayout } });
    assert.equal(response.status, 400);
    assert.equal((await response.json() as { messageKey?: string }).messageKey, "err.homeFilterInvalid");
  }
  assert.deepEqual(harness.state.userData![CAROL]!.prefs.homeLayout, before);
});

test("settings export rechecks the captured administrator after flushing metadata", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.onFlush = async () => { harness.state.users!.find((user) => user.id === ADA)!.secret = "rotated"; };
  const response = await api(harness.base, "/api/settings/export", { user: "ada" });
  assert.equal(response.status, 403);
  assert.equal((await response.text()).includes("media.example"), false);
});

test("settings import leaves the two-factor requirement as it was", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.settings.requireAdminTwoFactor = true;

  const response = await api(harness.base, "/api/settings/import", {
    method: "POST",
    user: "ada",
    body: {
      format: "stremio-offline-settings",
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: { concurrentDownloads: 2, secureMode: true, realDebridToken: "", tmdbApiKey: "", requireAdminTwoFactor: false },
      addons: [],
      libraries: [],
    },
  });

  assert.equal(response.status, 200);
  assert.equal(harness.state.settings.requireAdminTwoFactor, true);
});

test("an export for sharing carries no secret and cannot be restored", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.addons = [sourceAddon("https://source.example/my-token/manifest.json")];

  const answer = await api(harness.base, "/api/settings/export?redacted=1", { user: "ada" });
  const text = await answer.text();
  assert.equal(answer.status, 200);
  assert.match(answer.headers.get("content-disposition") ?? "", /redacted/);
  for (const secret of ["rd-token", "tmdb-key", "my-token", "media.example", "account-1"]) assert.equal(text.includes(secret), false, secret);
  assert.match(text, /source\.example/);

  const restored = await api(harness.base, "/api/settings/import", { method: "POST", user: "ada", body: JSON.parse(text) });
  assert.equal(restored.status, 400);
  assert.equal((await restored.json() as { messageKey?: string }).messageKey, "err.backupRedacted");
  assert.equal(harness.state.settings.realDebridToken, "rd-token");
});

test("an export with a password restores with that password and with no other", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const answer = await api(harness.base, "/api/settings/export", { method: "POST", user: "ada", body: { password: "correct horse" } });
  assert.equal(answer.status, 200);
  const backup = await answer.json() as Record<string, unknown>;
  assert.equal(JSON.stringify(backup).includes("rd-token"), false);
  const restore = (body: unknown) => api(harness.base, "/api/settings/import", { method: "POST", user: "ada", body });
  const key = async (body: unknown) => (await (await restore(body)).json() as { messageKey?: string }).messageKey;

  harness.state.settings.realDebridToken = "changed since";
  assert.equal(await key(backup), "err.backupPasswordNeeded");
  assert.equal(await key({ backup, password: "wrong horse!" }), "err.backupPasswordWrong");
  assert.equal(harness.state.settings.realDebridToken, "changed since");
  assert.equal((await restore({ backup, password: "correct horse" })).status, 200);
  assert.equal(harness.state.settings.realDebridToken, "rd-token");
});

test("every kind of export stays an administrator's", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  assert.equal((await api(harness.base, "/api/settings/export?redacted=1", { user: "carol" })).status, 403);
  assert.equal((await api(harness.base, "/api/settings/export", { method: "POST", user: "carol", body: { password: "correct horse" } })).status, 403);
  const short = await api(harness.base, "/api/settings/export", { method: "POST", user: "ada", body: { password: "short" } });
  assert.equal((await short.json() as { messageKey?: string }).messageKey, "err.backupPasswordShort");
});

test("the backup schedule travels in the settings backup", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.settings.instanceBackup = "daily";
  const backup = await (await api(harness.base, "/api/settings/export", { user: "ada" })).json() as { settings: { instanceBackup?: string } };
  assert.equal(backup.settings.instanceBackup, "daily");
  delete harness.state.settings.instanceBackup;
  assert.equal((await api(harness.base, "/api/settings/import", { method: "POST", user: "ada", body: backup })).status, 200);
  assert.equal(harness.state.settings.instanceBackup, "daily");
});

interface Preview {
  settings: string[]; missing: string[]; newRules: number;
  addons: { added: string[]; removed: string[]; changed: string[]; reordered: boolean };
  mediaServers?: { before: string[]; after: string[] };
}

test("a preview of one's own export finds nothing to change", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.state.addons.push(sourceAddon("http://127.0.0.1:1/secret/manifest.json"));
  const backup = await (await api(harness.base, "/api/settings/export", { user: "ada" })).json();
  const response = await api(harness.base, "/api/settings/import/preview", { method: "POST", user: "ada", body: backup });
  assert.equal(response.status, 200, await response.clone().text());
  const preview = await response.json() as Preview;
  assert.deepEqual(preview.settings, []);
  assert.deepEqual(preview.addons, { added: [], removed: [], changed: [], reordered: false });
  assert.deepEqual([preview.missing, preview.newRules], [[], 0]);
});

test("a preview names what the import then changes, writes nothing and repeats no secret", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const kept = sourceAddon("http://127.0.0.1:1/kept-secret/manifest.json");
  harness.state.addons.push(kept, { ...sourceAddon("http://127.0.0.1:1/gone-secret/manifest.json"), key: "gone", manifest: { ...kept.manifest, id: "gone", name: "Gone" } });
  const backup = await (await api(harness.base, "/api/settings/export", { user: "ada" })).json() as { settings: Record<string, unknown>; addons: Array<Record<string, unknown>> };
  backup.settings.concurrentDownloads = 7;
  backup.settings.uiLanguage = "de";
  backup.settings.realDebridToken = "another-token";
  backup.addons = [
    { ...backup.addons[0], enabled: false },
    { ...backup.addons[0], manifestUrl: "http://127.0.0.1:1/new-secret/manifest.json" },
  ];
  const before = JSON.stringify(harness.state);

  const response = await api(harness.base, "/api/settings/import/preview", { method: "POST", user: "ada", body: backup });
  assert.equal(response.status, 200, await response.clone().text());
  const text = await response.text();
  const preview = JSON.parse(text) as Preview;
  assert.deepEqual(preview.settings.sort(), ["concurrentDownloads", "realDebridToken", "uiLanguage"]);
  assert.deepEqual(preview.addons, { added: [], removed: ["Gone"], changed: ["Source"], reordered: false });
  assert.deepEqual(preview.missing, ["127.0.0.1:1"]);
  assert.deepEqual(preview.mediaServers, { before: ["Home"], after: ["Home"] });
  assert.doesNotMatch(text, /secret|token"?:|another-token|rd-token/);
  assert.equal(JSON.stringify(harness.state), before);
  assert.equal(harness.writes(), 0);
  assert.equal(harness.queueChanges(), 0);

  assert.equal((await api(harness.base, "/api/settings/import?skipMissing=1", { method: "POST", user: "ada", body: backup })).status, 200);
  assert.equal(harness.state.settings.concurrentDownloads, 7);
  assert.deepEqual(harness.state.addons.map(({ key, enabled }) => ({ key, enabled })), [{ key: kept.key, enabled: false }]);
});

test("a preview is an administrator's, and a locked file needs its password there too", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const locked = await (await api(harness.base, "/api/settings/export", { method: "POST", user: "ada", body: { password: "correct horse" } })).json();
  const ask = (user: "ada" | "carol", password: string) =>
    api(harness.base, "/api/settings/import/preview", { method: "POST", user, body: { backup: locked, password } });
  const wrong = await ask("ada", "wrong horse");
  assert.equal((await wrong.json() as { messageKey?: string }).messageKey, "err.backupPasswordWrong");
  assert.equal((await ask("ada", "correct horse")).status, 200);
  assert.equal((await ask("carol", "correct horse")).status, 403);
});

test("the import and its preview both take a large body", () => {
  for (const path of ["/api/settings/import", "/api/settings/import/", "/api/settings/import/preview", "/API/settings/import/preview/"]) assert.ok(isSettingsImportPath(path), path);
  for (const path of ["/api/settings", "/api/settings/import/other", "/api/lists/import"]) assert.ok(!isSettingsImportPath(path), path);
});
