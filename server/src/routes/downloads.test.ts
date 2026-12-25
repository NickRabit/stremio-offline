import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { DeviceTransfers } from "../device-transfers.js";
import { ownerMayDownload, type DownloadQueue, type DownloadSelection, type PendingAdmissionOutcome, type PendingAdmissionRequest } from "../downloads.js";
import { AppError, messageKeyOf } from "../errors.js";
import type { LibraryRecord } from "../libraries.js";
import { sealRemoteContent } from "../media-server-reference.js";
import type { RemoteDownloadReference } from "../media-server-download.js";
import type { ResourceOwner } from "../media-resources.js";
import { defaultDownloadSettings, type MediaInfo } from "../naming.js";
import type { SourceAdmissionSnapshotV1 } from "../source-admission.js";
import { defaultTemplateParameters, RULE_PRESETS, SOURCE_PROFILE_IDS, type SourceProfileTemplate } from "../source-profiles.js";
import type { Store, StoredSourceProfile, UserPrefs } from "../store.js";
import type { AddonDownloadSettings, DownloadTargetSettings, StreamItem } from "../types.js";
import type { DownloadBulkResponse, DownloadDrainView, DownloadSnapshot, DownloadStatus, DownloadWindowState } from "../api-types.js";
import type { UserRecord } from "../users.js";
import { registerDownloadRoutes, type DownloadsDeps } from "./downloads.js";

interface Harness {
  base: string;
  transfers: DeviceTransfers;
  added: Array<{ title: string; ownerUserId?: string; settings?: DownloadTargetSettings; stream?: StreamItem; media?: MediaInfo; remoteDownload?: RemoteDownloadReference }>;
  references: Array<{ stream: StreamItem; owner: ResourceOwner }>;
  /** Every sealed source the route re-proved through the sources service before reading a
   *  destination off it. */
  assertions: StreamItem[];
  titles: string[];
  setViewer(viewer: UserRecord): void;
  actions: string[];
  moves: Array<{ id: string; direction: number }>;
  reorders: Array<{ ids: string[]; position: "top" | "bottom" }>;
  cleared: string[][];
  viewed: Array<{ id?: string; media?: MediaInfo; target?: string }>;
  pending: Array<{ type?: string; videoId?: string; selection?: DownloadSelection; media?: MediaInfo; ownerUserId?: string; sourceAdmission?: SourceAdmissionSnapshotV1; remoteItem?: { libraryId: string; connectionId: string; itemId: string } }>;
  pendingBatches: PendingAdmissionRequest[][];
  seriesBulkCalls: Array<{ ownerUserId: string; libraryId: string; seriesItemId: string; signal?: AbortSignal }>;
  seriesIdentityCalls: Array<{ ownerUserId: string; libraryId: string; seriesItemId: string; signal?: AbortSignal }>;
  drainViewers: Array<{ id?: string; admin: boolean }>;
  snapshotFilters: boolean[];
  setAddonAllowedUsers(key: string, allowedUsers: string[]): void;
  setLibraryVisibleTo(id: string, visibleTo: string[]): void;
  close(): Promise<void>;
}

/** A stream addon the bulk handler accepts: enabled, not a catalogue, with save rules. */
const streamAddon = (key: string, options: {
  enabled?: boolean;
  role?: string;
  allowedUsers?: string[];
  downloadSettings?: AddonDownloadSettings;
} = {}) => ({
  key,
  enabled: options.enabled ?? true,
  role: options.role ?? "source",
  ...(options.allowedUsers ? { allowedUsers: options.allowedUsers } : {}),
  manifest: { id: key, name: key, resources: [{ name: "stream" }] },
  downloadSettings: options.downloadSettings ?? defaultDownloadSettings(),
});

const ADA = "usr_00000001";
const BOB = "usr_00000002";
const ACTIVE_STATUSES: ReadonlySet<DownloadStatus> = new Set([
  "downloading", "checking", "waiting", "queued", "paused",
]);
type RouteJob = { id: string; ownerUserId?: string; target?: string; status?: DownloadStatus };

/** The folders an explicit target may name have to exist, so every library gets a real root. */
const MEDIA = mkdtempSync(path.join(tmpdir(), "routes-downloads-"));
process.on("exit", () => rmSync(MEDIA, { recursive: true, force: true }));
/** One configured library, shaped the way the store keeps it. */
const library = (id: string, type: "movie" | "series" | "mixed", extra: Partial<LibraryRecord> = {}): LibraryRecord => {
  const root = path.join(MEDIA, id);
  // "Sci-Fi  Classics" is named with two spaces on purpose: it is what the tidying a rule's
  // subfolder gets would collapse, so it proves an explicit target hands the name back as it
  // stands. A colon would say the same and is what the naming tests use, but Windows refuses
  // it in a path, and these folders are created for real.
  for (const folder of ["Kino", "S", "Sci-Fi  Classics"]) mkdirSync(path.join(root, folder), { recursive: true });
  return { id, name: id, type, root, enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: true, ...extra };
};
/** A record shaped the way the store keeps one, so the flags the check must not read are on it. */
const account = (id: string, role: "admin" | "user", downloadToLibrary: boolean): UserRecord => ({
  id, username: role === "admin" ? "ada" : "bob", role, createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary, downloadToDevice: true }, permissionsVersion: 0,
} as unknown as UserRecord);
/** The administrator a migrated install has: the flags say false and the role is what grants. */
const admin = account(ADA, "admin", false);
const ordinary = account(BOB, "user", true);
const denied = account(BOB, "user", false);

/** The routes take everything they need from the context, so the app here is a real express
 *  instance over fake collaborators that record what they were asked to do. */
const mount = async (
  addons: unknown[] = [streamAddon("stream-addon")],
  options: {
    viewer?: UserRecord;
    jobs?: RouteJob[];
    halt?: DownloadSnapshot["halt"];
    speedLimitMbps?: DownloadSnapshot["speedLimitMbps"];
    legacyOwnerId?: () => string | undefined;
    libraries?: unknown[];
    connections?: unknown[];
    remoteLibraries?: unknown[];
    source?: StreamItem;
    /** The media the route reads for the job's kind, so a native episode can be posed. */
    media?: MediaInfo;
    /** The local defaults a native copy without a configured destination falls back to. */
    settings?: { defaultMovieLibrary?: string; defaultSeriesLibrary?: string };
    downloadReference?: RemoteDownloadReference | (() => Promise<never>);
    /** A viewer the harness switches to while the handle is minted, or while the queue's `add`
     *  awaits, so a withdrawal that lands inside an await can be tested. */
    withdrawOnReference?: UserRecord;
    withdrawOnAdd?: UserRecord;
    /** The library a rule with no library lands in, either fixed or decided by the kind. */
    defaultLibrary?: LibraryRecord | ((kind: "movie" | "series") => LibraryRecord | undefined);
    addonOrder?: string[];
    prefs?: Partial<UserPrefs>;
    onCachedMeta?: () => void | Promise<void>;
    onPending?: (count: number) => void | Promise<void>;
    skipPending?: (count: number) => boolean;
    profiles?: StoredSourceProfile[];
    rememberFails?: true;
    seriesBulk?: {
      name: string;
      catalogueId?: string;
      episodes: Array<{ itemId: string; name: string; season?: number; episode?: number; premiereDate?: string }>;
      complete: boolean;
      errorKey?: string;
    } | (() => Promise<{
      name: string;
      catalogueId?: string;
      episodes: Array<{ itemId: string; name: string; season?: number; episode?: number; premiereDate?: string }>;
      complete: boolean;
      errorKey?: string;
    }>);
    activeEpisodeIn?: (input: { type: string; videoId: string; libraryId: string; seriesFolder: string; season: number; episode: number }) => boolean;
    pendingOutcomes?: Array<"queued" | "alreadyQueued" | "presentLocally" | "unresolved">;
    now?: () => number;
    window?: DownloadWindowState | null;
    drainFor?: (viewer: { id?: string; admin: boolean }) => DownloadDrainView | null;
    downloadNowError?: (id: string) => AppError | undefined;
    actionError?: (action: "pause" | "resume" | "retry" | "remove", id: string) => unknown | undefined;
    onAction?: (action: "pause" | "resume" | "retry" | "remove", id: string) => void | Promise<void>;
    refuseResume?: (id: string) => boolean;
    moveBlock?: (ids: readonly string[], position: "top" | "bottom") => number;
    nestedHidden?: (library: LibraryRecord, relative: string, viewer: { id: string; role: "admin" | "user" } | undefined) => boolean;
  } = {},
): Promise<Harness> => {
  const jobs = options.jobs ?? [{ id: "job-1", ownerUserId: ADA }, { id: "job-2", ownerUserId: ADA }];
  const transfers = new DeviceTransfers();
  const held = { viewer: options.viewer ?? admin };
  const titles: string[] = [];
  const added: Array<{ title: string; ownerUserId?: string; settings?: DownloadTargetSettings; stream?: StreamItem; media?: MediaInfo; remoteDownload?: RemoteDownloadReference }> = [];
  const references: Array<{ stream: StreamItem; owner: ResourceOwner }> = [];
  const assertions: StreamItem[] = [];
  const actions: string[] = [];
  const moves: Array<{ id: string; direction: number }> = [];
  const reorders: Harness["reorders"] = [];
  const cleared: string[][] = [];
  const viewed: Array<{ id?: string; media?: MediaInfo; target?: string }> = [];
  const pending: Harness["pending"] = [];
  const pendingBatches: Harness["pendingBatches"] = [];
  const seriesIdentityCalls: Harness["seriesIdentityCalls"] = [];
  const seriesBulkCalls: Harness["seriesBulkCalls"] = [];
  const drainViewers: Harness["drainViewers"] = [];
  const snapshotFilters: boolean[] = [];
  const profiles = options.profiles ?? (["recommended", "providerPriority", "travel"] as const).map((template) => ({
    id: SOURCE_PROFILE_IDS[template],
    revision: 1,
    template,
    nameKey: `sourceProfile.${template}`,
    ...(template === "recommended" ? {} : { parameters: defaultTemplateParameters(template) }),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  /** What the queue does with an id it does not hold, so a foreign job can be compared with one. */
  const require = (name: string, id: string) => {
    if (!jobs.some((job) => job.id === id)) throw new AppError("The item was not found.", "err.itemNotFound");
    actions.push(`${name}:${id}`);
  };
  const act = async (action: "pause" | "resume" | "retry" | "remove", id: string) => {
    require(action, id);
    const error = options.actionError?.(action, id);
    if (error !== undefined) throw error;
    await options.onAction?.(action, id);
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job) return;
    if (action === "pause") {
      job.status = "paused";
    } else if ((action === "resume" || action === "retry") && options.refuseResume?.(id)) {
      // The real queue pauses a refused resume again instead of throwing.
      Object.assign(job, { status: "paused", pauseReason: "permission" });
    } else if (action === "resume" || action === "retry") {
      job.status = "queued";
    } else {
      jobs.splice(jobs.indexOf(job), 1);
    }
  };
  const queue = {
    snapshot: (include?: (job: RouteJob) => boolean) => {
      snapshotFilters.push(include !== undefined);
      return {
        jobs: include ? jobs.filter(include) : jobs,
        halt: options.halt ?? null,
        window: options.window ?? null,
        speedLimitMbps: options.speedLimitMbps ?? null,
        drain: null,
      };
    },
    ownerOf: (candidate: { ownerUserId?: string }) => {
      if (!candidate.ownerUserId) candidate.ownerUserId = options.legacyOwnerId?.();
      return candidate.ownerUserId;
    },
    drainFor: (viewer: { id?: string; admin: boolean }) => {
      drainViewers.push(viewer);
      return options.drainFor?.(viewer) ?? null;
    },
    list: () => jobs,
    find: (id: string) => jobs.find((job) => job.id === id) as DownloadSnapshot["jobs"][number] | undefined,
    add: async (title: string, stream: StreamItem, media: MediaInfo | undefined, settings: DownloadTargetSettings, ownerUserId?: string, remoteDownload?: RemoteDownloadReference) => {
      added.push({ title, ownerUserId, settings, stream, media, remoteDownload });
      if (options.withdrawOnAdd) held.viewer = options.withdrawOnAdd;
      return { id: "job-1", target: "Movies/Film/Film.mkv" };
    },
    addPending: async (_title: string, source: { type: string; videoId: string; selection?: DownloadSelection; remoteItem?: { libraryId: string; connectionId: string; itemId: string } }, media: MediaInfo | undefined, ownerUserId?: string, follow?: unknown, sourceAdmission?: SourceAdmissionSnapshotV1) => {
      assert.equal(follow, undefined);
      pending.push({ ...source, media, ownerUserId, sourceAdmission });
      await options.onPending?.(pending.length);
      if (options.skipPending?.(pending.length)) return undefined;
      return { id: "job-1" };
    },
    admitPending: async (_title: string, source: { type: string; videoId: string; selection?: DownloadSelection; remoteItem?: { libraryId: string; connectionId: string; itemId: string } }, media: MediaInfo | undefined, ownerUserId?: string, sourceAdmission?: SourceAdmissionSnapshotV1) => {
      pending.push({ ...source, media, ownerUserId, sourceAdmission });
      await options.onPending?.(pending.length);
      const outcome = options.pendingOutcomes?.[pending.length - 1]
        ?? (options.skipPending?.(pending.length) ? "alreadyQueued" : "queued");
      return (outcome === "queued" ? { outcome, job: { id: "job-1" } } : { outcome }) as PendingAdmissionOutcome;
    },
    admitPendingBatch: async (requests: PendingAdmissionRequest[], ownerUserId: string | undefined): Promise<PendingAdmissionOutcome[]> => {
      pendingBatches.push(requests);
      const outcomes: PendingAdmissionOutcome[] = [];
      for (const request of requests) {
        outcomes.push(await queue.admitPending(
          request.title,
          request.source,
          request.media,
          ownerUserId,
          request.sourceAdmissionInput as SourceAdmissionSnapshotV1 | undefined,
        ));
      }
      return outcomes;
    },
    activeEpisodeIn: (_ownerUserId: string | undefined, input: { type: string; videoId: string; libraryId: string; seriesFolder: string; season: number; episode: number }) =>
      options.activeEpisodeIn?.(input) ?? false,
    pause: async (id: string) => { await act("pause", id); },
    resume: async (id: string) => { await act("resume", id); },
    retry: async (id: string) => { await act("retry", id); },
    startNow: async (id: string) => {
      require("now", id);
      const error = options.downloadNowError?.(id);
      if (error) throw error;
    },
    move: async (id: string, direction: number) => { moves.push({ id, direction }); },
    remove: async (id: string) => { await act("remove", id); },
    moveBlock: async (ids: readonly string[], position: "top" | "bottom") => {
      reorders.push({ ids: [...ids], position });
      return options.moveBlock?.(ids, position) ?? jobs.filter((job) => ids.includes(job.id)).length;
    },
    clearCompleted: async (include: (job: RouteJob) => boolean = () => true) => {
      const removed = jobs.filter((job) => job.status === "completed" && include(job));
      cleared.push(removed.map((job) => job.id));
      for (const job of removed) jobs.splice(jobs.indexOf(job), 1);
    },
  };
  const deps: DownloadsDeps = {
    store: {
      addons: () => addons,
      libraries: () => options.libraries ?? [],
      users: () => [held.viewer],
      mediaConnections: () => options.connections ?? [],
      remoteLibraries: () => options.remoteLibraries ?? [],
      settings: () => options.settings ?? {},
      prefs: () => ({ uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en", ...options.prefs }) as UserPrefs,
      userData: () => ({ addonOrder: options.addonOrder }),
      sourceProfiles: () => profiles,
    } as unknown as Store,
    nestedHidden: options.nestedHidden ?? (() => false),
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser: () => held.viewer,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async () => undefined,
    stopUserSessions: async () => undefined,
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    queue: queue as unknown as DownloadQueue,
    mediaSources: {
      assertCurrent: (stream: StreamItem) => { assertions.push(stream); },
      downloadReference: async (stream: StreamItem, owner: ResourceOwner) => {
        references.push({ stream, owner });
        if (options.withdrawOnReference) held.viewer = options.withdrawOnReference;
        const configured = options.downloadReference;
        if (typeof configured === "function") return configured();
        if (configured) return configured;
        throw new AppError("This library is read-only.", "library.readOnly", 403);
      },
      seriesEpisodesForBulk: async (input: { ownerUserId: string; libraryId: string; seriesItemId: string; signal?: AbortSignal }) => {
        seriesBulkCalls.push(input);
        if (options.seriesBulk === undefined) return null;
        return typeof options.seriesBulk === "function" ? options.seriesBulk() : structuredClone(options.seriesBulk);
      },
      seriesForBulk: async (input: { ownerUserId: string; libraryId: string; seriesItemId: string; signal?: AbortSignal }) => {
        seriesIdentityCalls.push(input);
        if (options.seriesBulk === undefined) return null;
        const listed = typeof options.seriesBulk === "function" ? await options.seriesBulk() : options.seriesBulk;
        if (!listed) return null;
        return { name: listed.name, ...(listed.catalogueId === undefined ? {} : { catalogueId: listed.catalogueId }) };
      },
    } as unknown as DownloadsDeps["mediaSources"],
    deviceTransfers: transfers,
    jobView: async <T extends { media?: MediaInfo; target?: string }>(job: T) => {
      viewed.push(job);
      return { ...job, viewed: true } as T;
    },
    sourceOf: () => options.source ?? ({} as StreamItem),
    ownerOf: () => ({ userId: ADA, sid: "sid-ada", expiresAt: Number.MAX_SAFE_INTEGER }),
    mediaSource: () => options.media,
    posterOf: (value) => value ? String(value) : undefined,
    rememberTitle: async (target) => { if (options.rememberFails) throw new Error("disk full"); titles.push(target); },
    titleKey: () => ".",
    saveCatalogPoster: () => undefined,
    libraryKey: (value) => value,
    cachedMeta: async () => {
      await options.onCachedMeta?.();
      return null;
    },
    prefsOf: () => ({ uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en", ...options.prefs }) as UserPrefs,
    // The queue resolves a rule with no library to the default for the kind; tests name it
    // explicitly, and otherwise it is the single configured library.
    defaultDownloadLibrary: (kind) => typeof options.defaultLibrary === "function"
      ? options.defaultLibrary(kind)
      : options.defaultLibrary ?? (options.libraries as LibraryRecord[] | undefined)?.[0],
    ...(options.now === undefined ? {} : { now: options.now }),
  };
  const app = express();
  app.use(express.json());
  registerDownloadRoutes(app, deps);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    transfers,
    added,
    references,
    assertions,
    titles,
    setViewer: (viewer: UserRecord) => { held.viewer = viewer; },
    actions,
    moves,
    reorders,
    cleared,
    viewed,
    pending,
    pendingBatches,
    seriesBulkCalls,
    seriesIdentityCalls,
    drainViewers,
    snapshotFilters,
    setAddonAllowedUsers: (key, allowedUsers) => {
      const addon = addons.find((entry) => (entry as { key?: unknown }).key === key) as { allowedUsers?: string[] } | undefined;
      if (addon) addon.allowedUsers = allowedUsers;
    },
    setLibraryVisibleTo: (id, visibleTo) => {
      const entry = options.libraries?.find((candidate) => (candidate as LibraryRecord).id === id) as LibraryRecord | undefined;
      if (entry) entry.visibleTo = visibleTo;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

const api = (base: string, pathname: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: init.body === undefined ? {} : { "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const legacyDownloadsResponse = (
  harness: Harness,
  viewer: UserRecord,
  jobs: RouteJob[],
  options: {
    halt?: DownloadSnapshot["halt"];
    window?: DownloadWindowState | null;
    speedLimitMbps?: DownloadSnapshot["speedLimitMbps"];
    legacyOwnerId?: () => string | undefined;
    drainFor?: (viewer: { id?: string; admin: boolean }) => DownloadDrainView | null;
  },
  activeOnly: boolean,
) => {
  const resolved = jobs.map((job) => {
    const ownerUserId = job.ownerUserId ?? options.legacyOwnerId?.();
    return {
      ...job,
      ...(ownerUserId === undefined ? {} : { ownerUserId }),
    };
  });
  return {
    jobs: resolved
      .filter((job) =>
        (viewer.role === "admin" || job.ownerUserId === viewer.id)
        && (!activeOnly || (job.status !== undefined && ACTIVE_STATUSES.has(job.status)))
      )
      .map((job) => ({ ...job, mine: job.ownerUserId === viewer.id, viewed: true })),
    halt: options.halt ?? null,
    window: options.window ?? null,
    speedLimitMbps: options.speedLimitMbps ?? null,
    deviceTransfers: harness.transfers.list(viewer),
    drain: options.drainFor?.({ id: viewer.id, admin: viewer.role === "admin" }) ?? null,
  };
};

const keyOf = async (response: Response) => ((await response.json()) as { messageKey?: string }).messageKey;

const episodes = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `ep-${index}` }));
const profileSelection = (profileId: string, revision = 1) => ({ profile: { profileId, revision } });
const cataloguePrepareAddon = (libraryId: string) => streamAddon("stream-addon", {
  downloadSettings: {
    movie: defaultDownloadSettings().movie,
    series: { subfolder: "", layout: "structured", libraryId },
  },
});

/** A response the registry can wrap and dispose of without a socket behind it. */
class OpenResponse extends EventEmitter {
  statusCode = 200;
  writableFinished = false;
  private headers: Record<string, string | number> = {};
  setHeader(name: string, value: string | number) { this.headers[name.toLowerCase()] = value; return this; }
  getHeader(name: string) { return this.headers[name.toLowerCase()]; }
  write(_chunk: unknown) { return true; }
  end(_chunk?: unknown) { this.writableFinished = true; this.emit("close"); return this; }
  destroy() { this.emit("close"); }
}

const attachTransfer = (transfers: DeviceTransfers, ticketId: string, userId: string, username: string) => {
  transfers.attach(ticketId, { userId, username, filename: `${ticketId}.mkv`, source: "library" }, new OpenResponse() as unknown as express.Response);
};

test("GET /api/downloads returns the snapshot with every job passed through jobView", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads");
  assert.equal(response.status, 200);
  const body = await response.json() as { jobs: Array<{ id: string; viewed?: boolean }>; halt: unknown };
  assert.equal(body.halt, null);
  assert.deepEqual(body.jobs.map((job) => job.viewed), [true, true]);
  assert.deepEqual(harness.viewed.map((job) => job.id), ["job-1", "job-2"]);
});

test("GET /api/downloads can omit finished jobs without changing the unfiltered answer", async (t) => {
  const jobs: NonNullable<Parameters<typeof mount>[1]>["jobs"] = [
    { id: "queued", ownerUserId: BOB, status: "queued" },
    { id: "paused", ownerUserId: BOB, status: "paused" },
    { id: "downloading", ownerUserId: BOB, status: "downloading" },
    { id: "completed", ownerUserId: BOB, status: "completed" },
    { id: "failed", ownerUserId: BOB, status: "failed" },
    { id: "someone-else", ownerUserId: ADA, status: "queued" },
  ];
  const harness = await mount(undefined, { viewer: ordinary, jobs });
  t.after(harness.close);

  const all = await (await api(harness.base, "/api/downloads")).json() as { jobs: Array<{ id: string }> };
  assert.deepEqual(all.jobs.map((job) => job.id), ["queued", "paused", "downloading", "completed", "failed"]);

  const active = await (await api(harness.base, "/api/downloads?active=1")).json() as { jobs: Array<{ id: string }> };
  assert.deepEqual(active.jobs.map((job) => job.id), ["queued", "paused", "downloading"]);
});

test("GET /api/downloads keeps the whole response identical when the queue filters first", async (t) => {
  const halt: DownloadSnapshot["halt"] = {
    reason: "storage",
    at: "2026-11-22T10:00:00.000Z",
    message: "No space left on the disk.",
    messageKey: "err.noSpace",
  };
  const window: DownloadWindowState = { start: "01:00", end: "07:00", open: false, timeZone: "Europe/Prague" };
  const drainFor = (viewer: { id?: string; admin: boolean }): DownloadDrainView => ({
    id: `drain-${viewer.id}`,
    at: "2026-11-22T09:00:00.000Z",
    completed: viewer.admin ? 4 : 2,
    failed: viewer.admin ? 3 : 1,
    paused: viewer.admin ? 2 : 0,
  });
  const activeJobs: RouteJob[] = [
    { id: "bob-queued", ownerUserId: BOB, status: "queued" },
    { id: "legacy", status: "paused" },
    { id: "bob-completed", ownerUserId: BOB, status: "completed" },
    { id: "ada-downloading", ownerUserId: ADA, status: "downloading" },
    { id: "ada-failed", ownerUserId: ADA, status: "failed" },
  ];
  const finishedJobs: RouteJob[] = [
    { id: "bob-completed", ownerUserId: BOB, status: "completed" },
    { id: "ada-failed", ownerUserId: ADA, status: "failed" },
  ];
  const scenarios = [
    { jobs: activeJobs, paths: ["/api/downloads", "/api/downloads?active=1"] },
    { jobs: finishedJobs, paths: ["/api/downloads?active=1"] },
  ];

  for (const viewer of [ordinary, admin]) {
    for (const scenario of scenarios) {
      const options: NonNullable<Parameters<typeof mount>[1]> = {
        viewer, jobs: scenario.jobs, halt, window, speedLimitMbps: 12.5, legacyOwnerId: () => ADA, drainFor,
      };
      const harness = await mount(undefined, options);
      t.after(harness.close);
      attachTransfer(harness.transfers, `t-ada-${viewer.id}-${scenario.jobs.length}`, ADA, "ada");
      attachTransfer(harness.transfers, `t-bob-${viewer.id}-${scenario.jobs.length}`, BOB, "bob");
      for (const requestPath of scenario.paths) {
        const response = await api(harness.base, requestPath);
        assert.equal(response.status, 200);
        const actual = await response.json();
        assert.deepEqual(
          actual,
          legacyDownloadsResponse(harness, viewer, scenario.jobs, options, requestPath.includes("active=1")),
        );
      }
      assert.deepEqual(harness.snapshotFilters, scenario.paths.map(() => true));
    }
  }
});

test("GET /api/downloads resolves a legacy job owner before applying visibility", async (t) => {
  const jobs: RouteJob[] = [{ id: "legacy", status: "paused" }];
  for (const viewer of [admin, ordinary]) {
    const options = { viewer, jobs, legacyOwnerId: () => ADA };
    const harness = await mount(undefined, options);
    t.after(harness.close);
    const response = await api(harness.base, "/api/downloads?active=1");
    assert.equal(response.status, 200);
    assert.deepEqual(
      await response.json(),
      legacyDownloadsResponse(harness, viewer, jobs, options, true),
    );
    assert.deepEqual(harness.snapshotFilters, [true]);
  }
});

test("GET /api/downloads carries the window state for administrators and ordinary users", async (t) => {
  const window: DownloadWindowState = { start: "01:00", end: "07:00", open: false, timeZone: "Europe/Prague" };
  for (const viewer of [admin, ordinary]) {
    const harness = await mount([streamAddon("stream-addon")], { viewer, jobs: [{ id: "job-1", ownerUserId: BOB }], window });
    t.after(harness.close);
    const body = await (await api(harness.base, "/api/downloads")).json() as { window: DownloadWindowState | null };
    assert.deepEqual(body.window, window);
  }
});

test("GET /api/downloads asks the queue for the viewer's drain counts", async (t) => {
  const drainFor = (viewer: { id?: string; admin: boolean }): DownloadDrainView => ({
    id: "drain-1",
    at: "2026-11-12T01:00:00.000Z",
    completed: viewer.admin ? 3 : 1,
    failed: viewer.admin ? 2 : 0,
    paused: viewer.admin ? 4 : 1,
  });
  const administrator = await mount(undefined, { viewer: admin, drainFor });
  t.after(administrator.close);
  const all = await (await api(administrator.base, "/api/downloads")).json() as { drain?: DownloadDrainView };
  assert.deepEqual(all.drain, drainFor({ id: ADA, admin: true }));
  assert.deepEqual(administrator.drainViewers, [{ id: ADA, admin: true }]);

  const user = await mount(undefined, { viewer: ordinary, drainFor });
  t.after(user.close);
  const mine = await (await api(user.base, "/api/downloads")).json() as { drain?: DownloadDrainView };
  assert.deepEqual(mine.drain, drainFor({ id: BOB, admin: false }));
  assert.deepEqual(user.drainViewers, [{ id: BOB, admin: false }]);
});

test("GET /api/downloads carries a null drain for an account without finished jobs", async (t) => {
  const harness = await mount(undefined, { viewer: ordinary, drainFor: () => null });
  t.after(harness.close);
  const body = await (await api(harness.base, "/api/downloads")).json() as { drain?: DownloadDrainView | null };
  assert.equal(body.drain, null);
});

test("POST /api/downloads/:id/now is available to the owner and an administrator", async (t) => {
  const jobs = [{ id: "job-ada", ownerUserId: ADA }, { id: "job-bob", ownerUserId: BOB }];
  const user = await mount(undefined, { viewer: ordinary, jobs });
  t.after(user.close);
  assert.equal((await api(user.base, "/api/downloads/job-bob/now", { method: "POST" })).status, 204);
  assert.deepEqual(user.actions, ["now:job-bob"]);

  const administrator = await mount(undefined, { viewer: admin, jobs });
  t.after(administrator.close);
  assert.equal((await api(administrator.base, "/api/downloads/job-bob/now", { method: "POST" })).status, 204);
  assert.deepEqual(administrator.actions, ["now:job-bob"]);
});

test("POST /api/downloads/:id/now hides another account's job and passes through the waiting conflict", async (t) => {
  const forbidden = await mount(undefined, {
    viewer: ordinary,
    jobs: [{ id: "job-ada", ownerUserId: ADA }],
  });
  t.after(forbidden.close);
  const missing = await api(forbidden.base, "/api/downloads/job-ada/now", { method: "POST" });
  assert.equal(missing.status, 404);
  assert.equal(await keyOf(missing), "err.itemNotFound");
  assert.deepEqual(forbidden.actions, []);

  const conflict = await mount(undefined, {
    viewer: ordinary,
    jobs: [{ id: "job-bob", ownerUserId: BOB }],
    downloadNowError: (id) => id === "job-bob"
      ? new AppError("Only a download that waits for the window can be started now.", "err.downloadNowNotWaiting", 409)
      : undefined,
  });
  t.after(conflict.close);
  const refused = await api(conflict.base, "/api/downloads/job-bob/now", { method: "POST" });
  assert.equal(refused.status, 409);
  assert.equal(await keyOf(refused), "err.downloadNowNotWaiting");
});

test("GET /api/downloads shows an ordinary user only their own device transfers", async (t) => {
  const harness = await mount([streamAddon("stream-addon")], { viewer: ordinary });
  t.after(harness.close);
  attachTransfer(harness.transfers, "t-ada", ADA, "ada");
  attachTransfer(harness.transfers, "t-bob", BOB, "bob");

  const response = await api(harness.base, "/api/downloads");
  const body = await response.json() as { deviceTransfers: Array<{ userId: string; username?: string; state: string }> };
  assert.deepEqual(body.deviceTransfers.map((row) => row.userId), [BOB], "another account's transfer is invisible");
  assert.equal(body.deviceTransfers[0].state, "running");
  assert.equal("username" in body.deviceTransfers[0], false, "an ordinary user never sees a username");
});

test("GET /api/downloads shows an administrator every device transfer with usernames", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  attachTransfer(harness.transfers, "t-ada", ADA, "ada");
  attachTransfer(harness.transfers, "t-bob", BOB, "bob");

  const response = await api(harness.base, "/api/downloads");
  const body = await response.json() as { deviceTransfers: Array<{ userId: string; username?: string }> };
  assert.deepEqual(body.deviceTransfers.map((row) => row.userId).sort(), [ADA, BOB].sort());
  assert.deepEqual(body.deviceTransfers.map((row) => row.username).sort(), ["ada", "bob"]);
});

test("GET /api/downloads marks mine only on the administrator's own jobs", async (t) => {
  const harness = await mount([streamAddon("stream-addon")], {
    viewer: admin,
    jobs: [{ id: "job-ada", ownerUserId: ADA }, { id: "job-bob", ownerUserId: BOB }],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads");
  const body = await response.json() as { jobs: Array<{ id: string; mine?: boolean }> };
  assert.deepEqual(body.jobs.map((job) => [job.id, job.mine]), [["job-ada", true], ["job-bob", false]]);
});

test("GET /api/downloads marks every visible job as mine for an ordinary account", async (t) => {
  const harness = await mount([streamAddon("stream-addon")], {
    viewer: ordinary,
    jobs: [{ id: "job-ada", ownerUserId: ADA }, { id: "job-bob", ownerUserId: BOB }],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads");
  const body = await response.json() as { jobs: Array<{ id: string; mine?: boolean }> };
  assert.deepEqual(body.jobs.map((job) => [job.id, job.mine]), [["job-bob", true]]);
});

test("POST /api/downloads/bulk refuses an empty episode list", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", { method: "POST", body: { title: "Show", episodes: [] } });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.missingEpisodes");
});

test("POST /api/downloads/bulk refuses more than 500 episodes", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", { method: "POST", body: { title: "Show", episodes: episodes(501) } });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.tooManyEpisodes");
});

test("catalogue bulk prepare filters scope and classifies in episode order", async (t) => {
  const shows = library("lib_prepare", "series", { visibleTo: [ADA] });
  mkdirSync(path.join(shows.root, "Show", "01 serie"), { recursive: true });
  writeFileSync(path.join(shows.root, "Show", "01 serie", "Show - S01E03.mkv"), "");
  const now = Date.parse("2026-01-15T00:00:00.000Z");
  const harness = await mount([cataloguePrepareAddon(shows.id)], {
    libraries: [shows],
    now: () => now,
    activeEpisodeIn: (input) => input.videoId === "ep-queued",
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk/prepare", {
    method: "POST",
    body: {
      title: "Show",
      scope: "season",
      season: 1,
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      origin: {
        kind: "catalogue",
        media: { id: "tt-show", metaType: "series" },
        episodes: [
          { id: "ep-ready", season: 1, episode: 1, released: "2025-01-01T00:00:00.000Z" },
          { id: "ep-future", season: 1, episode: 2, released: "2026-02-01T00:00:00.000Z" },
          { id: "ep-in-target", season: 1, episode: 3 },
          { id: "ep-unnumbered", season: 1 },
          { id: "ep-queued", season: 1, episode: 4 },
          { id: "ep-other-season", season: 2, episode: 1 },
        ],
      },
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    origin: "catalogue",
    series: { title: "Show", catalogueId: "tt-show" },
    target: { libraryId: shows.id, libraryName: shows.name },
    episodes: [
      { id: "ep-ready", season: 1, episode: 1, status: "ready" },
      { id: "ep-future", season: 1, episode: 2, status: "unreleased" },
      { id: "ep-in-target", season: 1, episode: 3, status: "inTarget" },
      { id: "ep-unnumbered", season: 1, status: "unnumbered" },
      { id: "ep-queued", season: 1, episode: 4, status: "queued" },
    ],
    listing: { complete: true },
  });
});

test("catalogue bulk prepare includes specials only when a series request asks for them", async (t) => {
  const shows = library("lib_specials", "series", { visibleTo: [ADA] });
  const harness = await mount([cataloguePrepareAddon(shows.id)], { libraries: [shows] });
  t.after(harness.close);
  const request = (scope: "season" | "series", season?: number, specials?: boolean) => api(harness.base, "/api/downloads/bulk/prepare", {
    method: "POST",
    body: {
      title: "Show",
      scope,
      ...(season === undefined ? {} : { season }),
      ...(specials === undefined ? {} : { specials }),
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      origin: {
        kind: "catalogue",
        media: { id: "tt-show", metaType: "series" },
        episodes: [
          { id: "s1", season: 1, episode: 1 },
          { id: "s0", season: 0, episode: 1 },
          { id: "s2", season: 2, episode: 1 },
        ],
      },
    },
  });

  const withoutSpecials = await request("series");
  assert.equal(withoutSpecials.status, 200);
  assert.deepEqual((await withoutSpecials.json() as { episodes: Array<{ id: string }> }).episodes.map((episode) => episode.id), ["s1", "s2"]);

  const withSpecials = await request("series", undefined, true);
  assert.equal(withSpecials.status, 200);
  assert.deepEqual((await withSpecials.json() as { episodes: Array<{ id: string }> }).episodes.map((episode) => episode.id), ["s1", "s0", "s2"]);

  const seasonZero = await request("season", 0);
  assert.equal(seasonZero.status, 200);
  assert.deepEqual((await seasonZero.json() as { episodes: Array<{ id: string }> }).episodes.map((episode) => episode.id), ["s0"]);
});

test("catalogue bulk prepare requires a season and valid ids", async (t) => {
  const shows = library("lib_prepare_validation", "series", { visibleTo: [ADA] });
  const harness = await mount([cataloguePrepareAddon(shows.id)], { libraries: [shows] });
  t.after(harness.close);
  const missingSeason = await api(harness.base, "/api/downloads/bulk/prepare", {
    method: "POST",
    body: {
      title: "Show",
      scope: "season",
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      origin: { kind: "catalogue", media: {}, episodes: [{ id: "ep-1", season: 1, episode: 1 }] },
    },
  });
  assert.equal(missingSeason.status, 400);
  assert.equal(await keyOf(missingSeason), "err.bulkSeasonRequired");

  const missingId = await api(harness.base, "/api/downloads/bulk/prepare", {
    method: "POST",
    body: {
      title: "Show",
      scope: "series",
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      origin: { kind: "catalogue", media: {}, episodes: [{ episode: 1 }] },
    },
  });
  assert.equal(missingId.status, 400);
  assert.equal(await keyOf(missingId), "err.invalidRequest");

  const tooMany = await api(harness.base, "/api/downloads/bulk/prepare", {
    method: "POST",
    body: {
      title: "Show",
      scope: "series",
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      origin: { kind: "catalogue", media: {}, episodes: episodes(5001) },
    },
  });
  assert.equal(tooMany.status, 400);
  assert.equal(await keyOf(tooMany), "err.tooManyEpisodes");
});

test("POST /api/downloads/bulk refuses a selection with no enabled stream addon", async (t) => {
  // The addon is there, but it is a catalogue: a stream cannot come from it.
  const harness = await mount([streamAddon("catalog-addon", { role: "catalog" })]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: { addonKeys: ["catalog-addon"] } },
  });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.missingDownloadSources");
});

test("POST /api/downloads/bulk refuses a selection with no audio language", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: { addonKeys: ["stream-addon"] } },
  });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.missingAudioLanguage");
});

test("POST /api/downloads/bulk refuses addons the caller may not use and queues only from the allowed ones", async (t) => {
  const harness = await mount(
    [streamAddon("open", { allowedUsers: [BOB] }), streamAddon("shut")],
    { viewer: ordinary },
  );
  t.after(harness.close);

  const refused = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: { addonKeys: ["shut"], audioLanguage: "en" } },
  });
  assert.equal(refused.status, 400);
  assert.equal(await keyOf(refused), "err.missingDownloadSources", "naming only a disallowed addon leaves nothing to pick from");

  const mixed = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: { addonKeys: ["shut", "open"], audioLanguage: "en" } },
  });
  assert.equal(mixed.status, 201);
  assert.deepEqual(harness.pending.map((source) => source.selection?.addonKeys), [["open"]], "the disallowed key never reaches the queue");
});

test("characterization: a legacy bulk submission drops duplicate provider keys", async (t) => {
  const harness = await mount(
    [streamAddon("open", { allowedUsers: [BOB] }), streamAddon("shut")],
    { viewer: ordinary },
  );
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(1),
      selection: {
        addonKeys: ["shut", "open", "open"],
        sourceStrategy: "largest",
        audioLanguage: "en-US",
      },
    },
  });
  assert.equal(response.status, 201, await response.text());
  const queued = harness.pending[0]!.selection!;
  assert.deepEqual(queued.addonKeys, ["open"]);
  assert.equal(queued.sourceStrategy, "largest");
  assert.equal(queued.audioLanguage, "en");
  assert.equal(queued.audioMode, "listed");
  assert.equal(queued.subtitleMode, "off");
});

test("POST /api/downloads/bulk refuses a selection rule this server cannot express", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const cases = [
    { sourceStrategy: "smallest" },
    { audioMode: "best" },
    { subtitleMode: 3 },
  ];
  for (const extra of cases) {
    const response = await api(harness.base, "/api/downloads/bulk", {
      method: "POST",
      body: {
        title: "Show",
        episodes: episodes(1),
        selection: { addonKeys: ["stream-addon"], audioLanguage: "en", ...extra },
      },
    });
    assert.equal(response.status, 400, JSON.stringify(extra));
    assert.equal(await keyOf(response), "err.selectionUpgradeRequired", JSON.stringify(extra));
  }
  assert.deepEqual(harness.pending, [], "nothing is queued");
});

test("POST /api/downloads/bulk keeps today's defaults when legacy selection modes are omitted", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(1),
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
    },
  });
  assert.equal(response.status, 201, await response.text());
  const queued = harness.pending[0]?.selection;
  assert.equal(queued?.sourceStrategy, "priority");
  assert.equal(queued?.audioMode, "listed");
  assert.equal(queued?.subtitleMode, "off");
});

test("profile bulk materializes Travel in the user's addon order with frozen language preferences", async (t) => {
  const settings = (subfolder: string): AddonDownloadSettings => ({
    movie: { subfolder, layout: "structured" },
    series: { subfolder, layout: "flat" },
  });
  const harness = await mount([
    streamAddon("alpha", { allowedUsers: [BOB], downloadSettings: settings("Alpha") }),
    streamAddon("beta", { allowedUsers: [BOB], downloadSettings: settings("Travel") }),
    streamAddon("shut"),
  ], {
    viewer: ordinary,
    addonOrder: ["beta", "alpha"],
    prefs: { audioLanguage: "Czech", subtitleLanguage: "ENG" },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(1),
      selection: profileSelection(SOURCE_PROFILE_IDS.travel),
    },
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.deepEqual(body, { added: 1, skipped: 0, results: [{ id: "ep-0", outcome: "queued" }] });

  const queued = harness.pending[0]!;
  const snapshot = queued.sourceAdmission!;
  assert.deepEqual(snapshot.profile, { id: SOURCE_PROFILE_IDS.travel, revision: 1, template: "travel" });
  assert.equal(snapshot.operation, "downloadToLibrary");
  assert.deepEqual(snapshot.providerKeys, ["addon:beta", "addon:alpha"]);
  assert.deepEqual(snapshot.policy.constraints.audio, { mode: "preferred", preferred: { code: "cs" } });
  assert.deepEqual(snapshot.policy.constraints.subtitles, { mode: "optional", preferred: { code: "en" } });
  assert.deepEqual(snapshot.policy.constraints.heightPixels, { min: 480 });
  assert.deepEqual(
    snapshot.policy.criteria.find((criterion) => criterion.kind === "providerOrder"),
    { kind: "providerOrder", keys: ["addon:beta", "addon:alpha"] },
  );
  assert.deepEqual(queued.selection?.addonKeys, ["beta", "alpha"]);
  assert.equal(queued.selection?.audioLanguage, "cs");
  assert.equal(queued.selection?.subtitleLanguage, "en");
  assert.deepEqual(queued.selection?.targetSettings, { subfolder: "Travel", layout: "flat" });
});

test("profile bulk reports queue skips separately from added jobs", async (t) => {
  const harness = await mount([streamAddon("stream-addon", { allowedUsers: [BOB] })], {
    viewer: ordinary,
    skipPending: (count) => count === 1,
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(2),
      selection: profileSelection(SOURCE_PROFILE_IDS.travel),
    },
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    added: 1,
    skipped: 1,
    results: [
      { id: "ep-0", outcome: "alreadyQueued" },
      { id: "ep-1", outcome: "queued" },
    ],
  });
});

test("profile bulk materializes Provider Priority and keeps the request target separate", async (t) => {
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const harness = await mount([
    streamAddon("alpha", { allowedUsers: [BOB] }),
    streamAddon("beta", { allowedUsers: [BOB] }),
  ], {
    viewer: ordinary,
    libraries: [shows],
    addonOrder: ["beta", "alpha"],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(1),
      selection: profileSelection(SOURCE_PROFILE_IDS.providerPriority),
      target: { libraryId: shows.id, subfolder: "S", layout: "flat" },
    },
  });
  assert.equal(response.status, 201, await response.text());
  const snapshot = harness.pending[0]!.sourceAdmission!;
  assert.deepEqual(snapshot.providerKeys, ["addon:beta", "addon:alpha"]);
  assert.deepEqual(
    snapshot.policy.criteria.find((criterion) => criterion.kind === "providerOrder"),
    { kind: "providerOrder", keys: ["addon:beta", "addon:alpha"] },
  );
  assert.deepEqual(harness.pending[0]?.selection?.targetSettings, {
    subfolder: "S",
    layout: "flat",
    libraryId: shows.id,
    explicit: true,
  });
});

test("a stored Travel variant admits through bulk with its explicit order and height", async (t) => {
  const profile: StoredSourceProfile = {
    id: "6202fb7a-ddf0-4e95-b9c7-202a9c62b35f",
    revision: 1,
    template: "travel",
    name: "Travel 720",
    parameters: {
      scope: { mode: "selected", addonKeys: ["beta", "alpha"] },
      providerOrder: { addonKeys: ["alpha", "beta"] },
      audioMode: "preferred",
      subtitleMode: "optional",
      heightPixels: { min: 720 },
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const harness = await mount([
    streamAddon("alpha", { allowedUsers: [BOB] }),
    streamAddon("beta", { allowedUsers: [BOB] }),
  ], {
    viewer: ordinary,
    addonOrder: ["beta", "alpha"],
    profiles: [profile],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(1),
      selection: profileSelection(profile.id),
    },
  });
  assert.equal(response.status, 201, await response.text());
  const snapshot = harness.pending[0]!.sourceAdmission!;
  assert.deepEqual(snapshot.profile, { id: profile.id, revision: 1, template: "travel" });
  assert.deepEqual(snapshot.providerKeys, ["addon:alpha", "addon:beta"]);
  assert.deepEqual(snapshot.policy.constraints.heightPixels, { min: 720 });
});

test("bulk admission materializes every rule preset with the episode size limit", async (t) => {
  const profiles = RULE_PRESETS.map((preset) => ({
    id: preset.id,
    revision: 1,
    template: preset.template,
    nameKey: preset.nameKey,
    parameters: preset.rules,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  })) satisfies StoredSourceProfile[];
  const harness = await mount([streamAddon("rule-addon", { allowedUsers: [BOB] })], {
    viewer: ordinary,
    profiles,
  });
  t.after(harness.close);

  for (const preset of RULE_PRESETS) {
    const response = await api(harness.base, "/api/downloads/bulk", {
      method: "POST",
      body: {
        title: "Show",
        episodes: episodes(1),
        selection: profileSelection(preset.id),
      },
    });
    assert.equal(response.status, 201, await response.text());
    const snapshot = harness.pending.at(-1)!.sourceAdmission!;
    assert.deepEqual(snapshot.profile, { id: preset.id, revision: 1, template: "rules" });
    assert.deepEqual(
      snapshot.policy.constraints.bytes,
      preset.rules.sizeGb.episode.max === null
        ? undefined
        : { max: preset.rules.sizeGb.episode.max * 1_000_000_000 },
    );
  }
});

test("a film queued by a rules profile becomes one lazy movie job with the movie admission", async (t) => {
  const balanced = RULE_PRESETS.find((preset) => preset.id === SOURCE_PROFILE_IDS.balanced)!;
  const harness = await mount([streamAddon("stream-addon", { allowedUsers: [BOB] })], {
    viewer: ordinary,
    profiles: [{
      id: balanced.id,
      revision: 1,
      template: balanced.template,
      nameKey: balanced.nameKey,
      parameters: balanced.rules,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Heat",
      type: "movie",
      episodes: [{ id: "tt-film" }],
      media: { id: "tt-film", metaType: "movie", poster: "heat.jpg", background: "heat-wide.jpg", year: "1995" },
      selection: profileSelection(balanced.id),
    },
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  assert.deepEqual(JSON.parse(text), { added: 1, skipped: 0, results: [{ id: "tt-film", outcome: "queued" }] });
  assert.equal(harness.pending.length, 1);
  assert.equal(harness.pending[0]?.type, "movie");
  assert.equal(harness.pending[0]?.videoId, "tt-film");
  assert.deepEqual(harness.pending[0]?.media, {
    kind: "movie", title: "Heat", id: "tt-film", metaType: "movie", poster: "heat.jpg", background: "heat-wide.jpg", year: 1995,
  });
  assert.deepEqual(harness.pending[0]?.sourceAdmission?.profile, {
    id: balanced.id, revision: 1, template: "rules",
  });
  assert.deepEqual(harness.pending[0]?.sourceAdmission?.policy.constraints.bytes, { max: 12_000_000_000 });
});

test("a film bulk request refuses a legacy source selection", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Heat",
      type: "movie",
      episodes: [{ id: "tt-film" }],
      media: { id: "tt-film", metaType: "movie" },
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
    },
  });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.missingDownloadSources");
  assert.deepEqual(harness.pending, []);
});

test("a film bulk request refuses more than one entry or episode numbering", async (t) => {
  const balanced = RULE_PRESETS.find((preset) => preset.id === SOURCE_PROFILE_IDS.balanced)!;
  const harness = await mount([streamAddon("stream-addon", { allowedUsers: [BOB] })], {
    viewer: ordinary,
    profiles: [{
      id: balanced.id,
      revision: 1,
      template: balanced.template,
      nameKey: balanced.nameKey,
      parameters: balanced.rules,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }],
  });
  t.after(harness.close);

  for (const entries of [
    [{ id: "tt-film" }, { id: "tt-second" }],
    [{ id: "tt-film", season: 1 }],
    [{ id: "tt-film", episode: 1 }],
  ]) {
    const response = await api(harness.base, "/api/downloads/bulk", {
      method: "POST",
      body: {
        title: "Heat",
        type: "movie",
        episodes: entries,
        media: { id: "tt-film", metaType: "movie" },
        selection: profileSelection(balanced.id),
      },
    });
    assert.equal(response.status, 400);
    assert.equal(await keyOf(response), "err.invalidRequest");
  }
  assert.deepEqual(harness.pending, []);
});

test("a stored profile revision bump rejects a stale bulk submission", async (t) => {
  const profile: StoredSourceProfile = {
    id: "755d1c85-c935-47c9-8e23-92b72b942120",
    revision: 2,
    template: "travel",
    name: "Travel second revision",
    parameters: defaultTemplateParameters("travel"),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  };
  const harness = await mount([streamAddon("stream-addon", { allowedUsers: [BOB] })], {
    viewer: ordinary,
    profiles: [profile],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: profileSelection(profile.id, 1) },
  });
  assert.equal(response.status, 409);
  assert.equal(await keyOf(response), "err.sourceProfileRevisionStale");
  assert.deepEqual(harness.pending, []);
});

test("a stored Provider priority variant admits HTTP-only ascending policy", async (t) => {
  const profile: StoredSourceProfile = {
    id: "e79b34cb-eec4-4d61-b4ca-b4e12786ad17",
    revision: 1,
    template: "providerPriority",
    name: "Smallest HTTP",
    parameters: {
      scope: { mode: "allAvailable" },
      providerOrder: { from: "viewer" },
      sizeDirection: "asc",
      transfer: ["http"],
      audioMode: "preferred",
      subtitleMode: "optional",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const harness = await mount([streamAddon("stream-addon", { allowedUsers: [BOB] })], {
    viewer: ordinary,
    profiles: [profile],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: profileSelection(profile.id) },
  });
  assert.equal(response.status, 201, await response.text());
  const snapshot = harness.pending[0]!.sourceAdmission!;
  assert.deepEqual(snapshot.profile, {
    id: profile.id,
    revision: 1,
    template: "providerPriority",
  });
  assert.deepEqual(snapshot.policy.constraints.sourceKinds, [
    "localFile",
    "mediaServerOriginal",
    "http",
  ]);
  assert.deepEqual(
    snapshot.policy.criteria.find((criterion) => criterion.kind === "size"),
    { kind: "size", direction: "asc" },
  );
});

test("profile bulk materializes every job before the batched queue admission", async (t) => {
  const settings = (subfolder: string): AddonDownloadSettings => ({
    movie: { subfolder, layout: "structured" },
    series: { subfolder, layout: "flat" },
  });
  let harness!: Harness;
  harness = await mount([
    streamAddon("alpha", { allowedUsers: [BOB], downloadSettings: settings("Alpha") }),
    streamAddon("beta", { allowedUsers: [BOB], downloadSettings: settings("Beta") }),
    streamAddon("gamma", { allowedUsers: [BOB], downloadSettings: settings("Validated") }),
  ], {
    viewer: ordinary,
    addonOrder: ["gamma", "beta", "alpha"],
    onCachedMeta: () => harness.setAddonAllowedUsers("beta", []),
    onPending: (count) => {
      if (count === 1) harness.setAddonAllowedUsers("gamma", []);
    },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      media: { id: "tt1", metaType: "series" },
      episodes: episodes(2),
      selection: profileSelection(SOURCE_PROFILE_IDS.providerPriority),
    },
  });
  assert.equal(response.status, 201, await response.text());
  assert.deepEqual(
    harness.pending.map((job) => job.sourceAdmission?.providerKeys),
    [["addon:gamma", "addon:alpha"], ["addon:gamma", "addon:alpha"]],
  );
  assert.deepEqual(
    harness.pending.map((job) => job.selection?.addonKeys),
    [["gamma", "alpha"], ["gamma", "alpha"]],
  );
  assert.deepEqual(
    harness.pending.map((job) => job.selection?.targetSettings),
    [
      { subfolder: "Validated", layout: "flat" },
      { subfolder: "Validated", layout: "flat" },
    ],
  );
});

test("profile bulk sends the collected jobs in one batch after destination checks", async (t) => {
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  let harness!: Harness;
  harness = await mount([streamAddon("stream-addon", { allowedUsers: [BOB] })], {
    viewer: ordinary,
    libraries: [shows],
    onPending: (count) => {
      if (count === 1) harness.setLibraryVisibleTo(shows.id, []);
    },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(2),
      selection: profileSelection(SOURCE_PROFILE_IDS.travel),
      target: { libraryId: shows.id, subfolder: "S", layout: "flat" },
    },
  });
  assert.equal(response.status, 201);
  assert.equal(harness.pendingBatches.length, 1);
  assert.equal(harness.pending.length, 2);
});

test("profile bulk rejects criteria and admission snapshots supplied by the body", async (t) => {
  const harness = await mount([streamAddon("stream-addon")]);
  t.after(harness.close);
  const forged = [
    {
      ...profileSelection(SOURCE_PROFILE_IDS.travel),
      policy: { scope: { mode: "allAvailable" } },
      addonKeys: ["forged"],
      sourceStrategy: "largest",
      audioLanguage: "xx",
    },
    {
      ...profileSelection(SOURCE_PROFILE_IDS.travel),
      sourceAdmission: { schemaVersion: 1 },
    },
  ];

  for (const selection of forged) {
    const response = await api(harness.base, "/api/downloads/bulk", {
      method: "POST",
      body: { title: "Show", episodes: episodes(1), selection },
    });
    assert.equal(response.status, 400);
    assert.equal(await keyOf(response), "err.invalidSourceProfileReference");
  }
  assert.deepEqual(harness.pending, []);
});

test("profile bulk distinguishes stale and unknown references without leaking their identifiers", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const cases = [
    { selection: profileSelection(SOURCE_PROFILE_IDS.travel, 2), status: 409, key: "err.sourceProfileRevisionStale", id: SOURCE_PROFILE_IDS.travel },
    { selection: profileSelection("private-profile-id"), status: 400, key: "err.sourceProfileUnavailable", id: "private-profile-id" },
  ];

  for (const item of cases) {
    const response = await api(harness.base, "/api/downloads/bulk", {
      method: "POST",
      body: { title: "Show", episodes: episodes(1), selection: item.selection },
    });
    assert.equal(response.status, item.status);
    const text = await response.text();
    assert.equal((JSON.parse(text) as { messageKey?: string }).messageKey, item.key);
    assert.equal(text.includes(item.id), false);
  }
  assert.deepEqual(harness.pending, []);
});

test("profile bulk refuses the Recommended profile for library downloads", async (t) => {
  const harness = await mount([streamAddon("stream-addon")]);
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(1),
      selection: profileSelection(SOURCE_PROFILE_IDS.recommended),
    },
  });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.sourceProfileOperationUnavailable");
  assert.deepEqual(harness.pending, []);
});

test("profile bulk refuses a forbidden account and an empty provider scope", async (t) => {
  const forbidden = await mount([streamAddon("stream-addon")], { viewer: denied });
  t.after(forbidden.close);
  const refused = await api(forbidden.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: profileSelection(SOURCE_PROFILE_IDS.travel) },
  });
  assert.equal(refused.status, 403);
  assert.equal(await keyOf(refused), "err.sourceProfileOperationForbidden");
  assert.deepEqual(forbidden.pending, []);

  const empty = await mount([]);
  t.after(empty.close);
  const unavailable = await api(empty.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: profileSelection(SOURCE_PROFILE_IDS.providerPriority) },
  });
  assert.equal(unavailable.status, 400);
  assert.equal(await keyOf(unavailable), "err.sourceProviderScopeUnavailable");
  assert.deepEqual(empty.pending, []);
});

test("profile bulk maps an unavailable language preference to a keyed error", async (t) => {
  const harness = await mount([streamAddon("stream-addon")], { prefs: { audioLanguage: "xx" } });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: profileSelection(SOURCE_PROFILE_IDS.travel) },
  });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.sourceLanguagePreferenceUnavailable");
  assert.deepEqual(harness.pending, []);
});

test("legacy bulk selection remains lazy and queues without an admission snapshot", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      episodes: episodes(1),
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en", sourceStrategy: "largest" },
    },
  });
  assert.equal(response.status, 201);
  assert.equal(harness.pending[0]?.sourceAdmission, undefined);
  assert.equal(harness.pending[0]?.selection?.sourceStrategy, "largest");
});

test("POST /api/downloads/bulk refuses required subtitles without a subtitle language", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: { addonKeys: ["stream-addon"], audioLanguage: "en", subtitleMode: "required" } },
  });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.missingSubtitleLanguage");
});

test("POST /api/downloads/:id/move passes -1 for a negative direction and +1 for anything else", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (const direction of [-1, -5, 1, 7, undefined]) {
    const response = await api(harness.base, "/api/downloads/job-1/move", { method: "POST", body: { direction } });
    assert.equal(response.status, 204, String(direction));
  }
  assert.deepEqual(harness.moves, [
    { id: "job-1", direction: -1 },
    { id: "job-1", direction: -1 },
    { id: "job-1", direction: 1 },
    { id: "job-1", direction: 1 },
    { id: "job-1", direction: 1 },
  ]);
});

test("GET /api/downloads shows an administrator every job and a user only their own", async (t) => {
  const jobs = [{ id: "job-1", ownerUserId: ADA }, { id: "job-2", ownerUserId: BOB }];
  const administrator = await mount(undefined, { viewer: admin, jobs });
  t.after(administrator.close);
  const all = await (await api(administrator.base, "/api/downloads")).json() as { jobs: Array<{ id: string }>; halt: unknown };
  assert.deepEqual(all.jobs.map((job) => job.id), ["job-1", "job-2"], "an administrator sees every job");
  assert.equal(all.halt, null, "the queue-wide fields describe the queue, not a job");

  const user = await mount(undefined, { viewer: ordinary, jobs });
  t.after(user.close);
  const mine = await (await api(user.base, "/api/downloads")).json() as { jobs: Array<{ id: string }> };
  assert.deepEqual(mine.jobs.map((job) => job.id), ["job-2"], "a user sees only the jobs they asked for");
});

test("acting on somebody else's job answers exactly like an id that is not there", async (t) => {
  const harness = await mount(undefined, { viewer: ordinary, jobs: [{ id: "job-1", ownerUserId: ADA }] });
  t.after(harness.close);
  const actions: Array<{ method: string; path: string; body?: unknown }> = [
    { method: "POST", path: "/api/downloads/job-1/pause" },
    { method: "POST", path: "/api/downloads/job-1/resume" },
    { method: "POST", path: "/api/downloads/job-1/retry" },
    { method: "POST", path: "/api/downloads/job-1/now" },
    { method: "POST", path: "/api/downloads/job-1/move", body: { direction: 1 } },
    { method: "DELETE", path: "/api/downloads/job-1" },
  ];
  for (const { method, path, body } of actions) {
    const foreign = await api(harness.base, path, { method, body });
    const unknown = await api(harness.base, path.replace("job-1", "job-not-here"), { method, body });
    assert.equal(foreign.status, 404, `${method} ${path}`);
    assert.equal(foreign.status, unknown.status, `${method} ${path} answers with the same status`);
    const foreignBody = await foreign.json() as { messageKey?: string };
    assert.equal(foreignBody.messageKey, "err.itemNotFound", `${method} ${path}`);
    assert.deepEqual(foreignBody, await unknown.json(), `${method} ${path} gives nothing away`);
  }
  assert.deepEqual(harness.actions, [], "the queue is never asked to act on a job the caller does not own");
  assert.deepEqual(harness.moves, [], "a foreign job is never reordered");
});

test("DELETE /api/downloads clears an ordinary account's completed jobs only and lets an administrator clear all", async (t) => {
  const jobs = () => [
    { id: "ada-done", ownerUserId: ADA, status: "completed" as const },
    { id: "ada-active", ownerUserId: ADA, status: "downloading" as const },
    { id: "bob-done", ownerUserId: BOB, status: "completed" as const },
  ];
  const user = await mount(undefined, { viewer: ordinary, jobs: jobs() });
  t.after(user.close);
  assert.equal((await api(user.base, "/api/downloads", { method: "DELETE" })).status, 204);
  assert.deepEqual(user.cleared, [["bob-done"]]);

  const administrator = await mount(undefined, { viewer: admin, jobs: jobs() });
  t.after(administrator.close);
  assert.equal((await api(administrator.base, "/api/downloads", { method: "DELETE" })).status, 204);
  assert.deepEqual(administrator.cleared, [["ada-done", "bob-done"]]);
});

test("POST /api/downloads/actions scopes ordinary accounts to their own jobs", async (t) => {
  const harness = await mount(undefined, {
    viewer: ordinary,
    jobs: [
      { id: "mine", ownerUserId: BOB, status: "queued" },
      { id: "foreign", ownerUserId: ADA, status: "queued" },
    ],
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/actions", {
    method: "POST",
    body: { action: "pause", ids: ["mine", "foreign", "missing"] },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    applied: 1,
    skipped: 0,
    failed: 0,
    notFound: 2,
    results: [
      { id: "mine", outcome: "applied", status: "paused" },
      { id: "foreign", outcome: "notFound" },
      { id: "missing", outcome: "notFound" },
    ],
  } satisfies DownloadBulkResponse);
  assert.deepEqual(harness.actions, ["pause:mine"], "only the owned job reaches the queue");
});

test("an administrator may use bulk actions on every account's jobs", async (t) => {
  const harness = await mount(undefined, {
    viewer: admin,
    jobs: [
      { id: "ada-job", ownerUserId: ADA, status: "queued" },
      { id: "bob-job", ownerUserId: BOB, status: "queued" },
    ],
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/actions", {
    method: "POST",
    body: { action: "pause", ids: ["ada-job", "bob-job"] },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    applied: 2,
    skipped: 0,
    failed: 0,
    notFound: 0,
    results: [
      { id: "ada-job", outcome: "applied", status: "paused" },
      { id: "bob-job", outcome: "applied", status: "paused" },
    ],
  } satisfies DownloadBulkResponse);
  assert.deepEqual(harness.actions, ["pause:ada-job", "pause:bob-job"]);
});

test("bulk actions skip jobs whose current status is ineligible", async (t) => {
  const harness = await mount(undefined, {
    viewer: ordinary,
    jobs: [
      { id: "paused", ownerUserId: BOB, status: "paused" },
      { id: "queued", ownerUserId: BOB, status: "queued" },
      { id: "failed", ownerUserId: BOB, status: "failed" },
      { id: "completed", ownerUserId: BOB, status: "completed" },
    ],
  });
  t.after(harness.close);
  const cases = [
    { action: "pause", id: "paused" },
    { action: "retry", id: "queued" },
    { action: "resume", id: "failed" },
  ] as const;
  for (const entry of cases) {
    const response = await api(harness.base, "/api/downloads/actions", {
      method: "POST",
      body: { action: entry.action, ids: [entry.id] },
    });
    const body = await response.json() as DownloadBulkResponse;
    assert.equal(body.results[0]?.outcome, "skipped", entry.action);
    assert.equal(body.results[0]?.status, entry.id === "paused" ? "paused" : entry.id === "queued" ? "queued" : "failed");
  }
  assert.deepEqual(harness.actions, [], "ineligible ids never reach a queue method");

  const removed = await api(harness.base, "/api/downloads/actions", {
    method: "POST",
    body: { action: "remove", ids: ["completed"] },
  });
  assert.deepEqual(await removed.json(), {
    applied: 1,
    skipped: 0,
    failed: 0,
    notFound: 0,
    results: [{ id: "completed", outcome: "applied" }],
  } satisfies DownloadBulkResponse);
  assert.deepEqual(harness.actions, ["remove:completed"]);
});

test("bulk actions read each job's state when that id is processed", async (t) => {
  const jobs: RouteJob[] = [
    { id: "first", ownerUserId: BOB, status: "queued" },
    { id: "second", ownerUserId: BOB, status: "queued" },
  ];
  const harness = await mount(undefined, {
    viewer: ordinary,
    jobs,
    onAction: async (action, id) => {
      if (action === "pause" && id === "first") {
        jobs.find((job) => job.id === "second")!.status = "paused";
      }
    },
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/actions", {
    method: "POST",
    body: { action: "pause", ids: ["first", "second"] },
  });
  const body = await response.json() as DownloadBulkResponse;
  assert.deepEqual(body.results, [
    { id: "first", outcome: "applied", status: "paused" },
    { id: "second", outcome: "skipped", status: "paused" },
  ]);
  assert.equal(body.skipped, 1);
  assert.deepEqual(harness.actions, ["pause:first"], "the second id is judged after the first action");
});

test("one bulk action failure does not stop the remaining ids", async (t) => {
  const harness = await mount(undefined, {
    viewer: ordinary,
    jobs: [
      { id: "keyed", ownerUserId: BOB, status: "completed" },
      { id: "plain", ownerUserId: BOB, status: "completed" },
      { id: "later", ownerUserId: BOB, status: "completed" },
    ],
    actionError: (_action, id) => {
      if (id === "keyed") return new AppError("There is no space for this download.", "err.noSpace", 409, { needed: 42 });
      if (id === "plain") return new Error("guard failed");
      return undefined;
    },
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/actions", {
    method: "POST",
    body: { action: "remove", ids: ["keyed", "plain", "later"] },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    applied: 1,
    skipped: 0,
    failed: 2,
    notFound: 0,
    results: [
      {
        id: "keyed",
        outcome: "failed",
        status: "completed",
        errorKey: "err.noSpace",
        error: "There is no space for this download.",
        errorVars: { needed: 42 },
      },
      { id: "plain", outcome: "failed", status: "completed", error: "The action failed." },
      { id: "later", outcome: "applied" },
    ],
  } satisfies DownloadBulkResponse);
  assert.deepEqual(harness.actions, ["remove:keyed", "remove:plain", "remove:later"]);
});

test("bulk actions process duplicate ids once", async (t) => {
  const harness = await mount(undefined, {
    viewer: ordinary,
    jobs: [{ id: "job", ownerUserId: BOB, status: "queued" }],
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/actions", {
    method: "POST",
    body: { action: "pause", ids: ["job", "job"] },
  });
  assert.deepEqual(await response.json(), {
    applied: 1,
    skipped: 0,
    failed: 0,
    notFound: 0,
    results: [{ id: "job", outcome: "applied", status: "paused" }],
  } satisfies DownloadBulkResponse);
  assert.deepEqual(harness.actions, ["pause:job"]);
});

test("POST /api/downloads/actions rejects every invalid body with err.invalidRequest", async (t) => {
  const harness = await mount(undefined, { viewer: ordinary });
  t.after(harness.close);
  const invalidBodies: unknown[] = [
    { action: "stop", ids: ["job-1"] },
    { action: "pause", ids: "job-1" },
    { action: "pause", ids: [] },
    { action: "pause", ids: Array(1001).fill("job-1") },
    { action: "pause", ids: [1] },
    { action: "pause", ids: [""] },
    { action: "pause", ids: ["x".repeat(201)] },
    { action: "pause", ids: ["job-1"], requestId: 1 },
    { action: "pause", ids: ["job-1"], requestId: "" },
    { action: "pause", ids: ["job-1"], requestId: "x".repeat(101) },
  ];
  for (const body of invalidBodies) {
    const response = await api(harness.base, "/api/downloads/actions", { method: "POST", body });
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(await keyOf(response), "err.invalidRequest");
  }
  assert.deepEqual(harness.actions, [], "invalid requests run nothing");
});

test("bulk actions replay one account's request without sharing it with another account", async (t) => {
  const harness = await mount(undefined, {
    viewer: ordinary,
    jobs: [{ id: "job", ownerUserId: BOB, status: "queued" }],
  });
  t.after(harness.close);
  const request = { action: "pause", ids: ["job"], requestId: "same-request" };
  const first = await api(harness.base, "/api/downloads/actions", { method: "POST", body: request });
  const firstBody = await first.json();
  const replay = await api(harness.base, "/api/downloads/actions", { method: "POST", body: request });
  assert.deepEqual(await replay.json(), firstBody);
  assert.deepEqual(harness.actions, ["pause:job"], "the replay queues nothing");

  harness.setViewer(admin);
  const otherAccount = await api(harness.base, "/api/downloads/actions", { method: "POST", body: request });
  const otherBody = await otherAccount.json() as DownloadBulkResponse;
  assert.equal(otherBody.results[0]?.outcome, "skipped", "the administrator ran again against the current state");
  assert.deepEqual(harness.actions, ["pause:job"], "the new state made the action ineligible rather than a replay");
});

test("a requestId reused with a different body is refused instead of replayed", async (t) => {
  const harness = await mount(undefined, {
    viewer: ordinary,
    jobs: [{ id: "job", ownerUserId: BOB, status: "queued" }, { id: "other", ownerUserId: BOB, status: "queued" }],
  });
  t.after(harness.close);
  await api(harness.base, "/api/downloads/actions", { method: "POST", body: { action: "pause", ids: ["job"], requestId: "reused" } });
  const mismatch = await api(harness.base, "/api/downloads/actions", { method: "POST", body: { action: "pause", ids: ["other"], requestId: "reused" } });
  assert.equal(mismatch.status, 400);
  assert.deepEqual(harness.actions, ["pause:job"]);
});

test("concurrent bulk action replays wait for one execution", async (t) => {
  let started!: () => void;
  let release!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const harness = await mount(undefined, {
    viewer: ordinary,
    jobs: [{ id: "job", ownerUserId: BOB, status: "queued" }],
    onAction: async () => {
      started();
      await gate;
    },
  });
  t.after(harness.close);
  const body = { action: "pause", ids: ["job"], requestId: "concurrent" };
  const first = api(harness.base, "/api/downloads/actions", { method: "POST", body });
  await began;
  const second = api(harness.base, "/api/downloads/actions", { method: "POST", body });
  // Give the second request time to reach the replay lookup while the first is still blocked.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(harness.actions, ["pause:job"]);
  release();
  const [firstResponse, secondResponse] = await Promise.all([first, second]);
  assert.deepEqual(await firstResponse.json(), await secondResponse.json());
  assert.deepEqual(harness.actions, ["pause:job"]);
});

test("a resume the queue refuses is reported as failed, not applied", async (t) => {
  const harness = await mount(undefined, {
    viewer: admin,
    jobs: [{ id: "held", ownerUserId: BOB, status: "paused" }, { id: "free", ownerUserId: BOB, status: "paused" }],
    refuseResume: (id) => id === "held",
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/actions", { method: "POST", body: { action: "resume", ids: ["held", "free"] } });
  const summary = await response.json() as DownloadBulkResponse;
  assert.equal(summary.applied, 1);
  assert.equal(summary.failed, 1);
  const held = summary.results.find((result) => result.id === "held");
  assert.equal(held?.outcome, "failed");
  assert.equal(held?.status, "paused");
  assert.equal(held?.errorKey, "err.cannotResume");
});

test("POST /api/downloads/reorder is administrator-only and moves one block", async (t) => {
  const jobs = [{ id: "job-1", ownerUserId: ADA }, { id: "job-2", ownerUserId: BOB }];
  const user = await mount(undefined, { viewer: ordinary, jobs });
  t.after(user.close);
  const refused = await api(user.base, "/api/downloads/reorder", {
    method: "POST",
    body: { ids: ["job-1"], position: "top" },
  });
  assert.equal(refused.status, 403);
  assert.equal(await keyOf(refused), "err.notAllowed");
  assert.deepEqual(user.reorders, []);

  const administrator = await mount(undefined, {
    viewer: admin,
    jobs,
    moveBlock: () => 2,
  });
  t.after(administrator.close);
  const moved = await api(administrator.base, "/api/downloads/reorder", {
    method: "POST",
    body: { ids: ["job-2", "job-1"], position: "bottom" },
  });
  assert.equal(moved.status, 200);
  assert.deepEqual(await moved.json(), { moved: 2 });
  assert.deepEqual(administrator.reorders, [{ ids: ["job-2", "job-1"], position: "bottom" }]);

  const invalid = await api(administrator.base, "/api/downloads/reorder", {
    method: "POST",
    body: { ids: ["job-1"], position: "middle" },
  });
  assert.equal(invalid.status, 400);
  assert.equal(await keyOf(invalid), "err.invalidRequest");
  assert.equal(administrator.reorders.length, 1, "an invalid reorder reaches no queue method");
});

test("POST /api/downloads/:id/move reorders the caller's own job, and an administrator may reorder anyone's", async (t) => {
  const jobs = [{ id: "job-ada", ownerUserId: ADA }, { id: "job-bob", ownerUserId: BOB }];
  const user = await mount(undefined, { viewer: ordinary, jobs });
  t.after(user.close);
  assert.equal((await api(user.base, "/api/downloads/job-bob/move", { method: "POST", body: { direction: -1 } })).status, 204);
  assert.deepEqual(user.moves, [{ id: "job-bob", direction: -1 }]);

  const administrator = await mount(undefined, { viewer: admin, jobs });
  t.after(administrator.close);
  assert.equal((await api(administrator.base, "/api/downloads/job-bob/move", { method: "POST", body: { direction: 1 } })).status, 204);
  assert.deepEqual(administrator.moves, [{ id: "job-bob", direction: 1 }]);
});

test("a queued download is answered as queued though its title could not be stored", async (t) => {
  const harness = await mount(undefined, { rememberFails: true });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film" } });
  assert.equal(harness.added.length, 1);
  assert.equal(response.status, 201);
});

test("POST /api/downloads refuses an account without the library permission and queues nothing", async (t) => {
  const harness = await mount(undefined, { viewer: denied });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film" } });
  assert.equal(response.status, 403);
  assert.equal(await keyOf(response), "err.downloadLibraryNotAllowed");
  assert.deepEqual(harness.added, [], "nothing is queued");
});

test("POST /api/downloads/bulk refuses an account without the library permission", async (t) => {
  const harness = await mount(undefined, { viewer: denied });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: { addonKeys: ["stream-addon"], audioLanguage: "en" } },
  });
  assert.equal(response.status, 403);
  assert.equal(await keyOf(response), "err.downloadLibraryNotAllowed");
  assert.deepEqual(harness.pending, [], "nothing is queued");
});

test("an administrator queues onto the NAS whatever the stored flags say", async (t) => {
  // The flags are what an ordinary user is granted; an administrator passes by role alone,
  // and a migrated administrator's stored flags need not say true.
  assert.equal(admin.permissions.downloadToLibrary, false);
  const harness = await mount(undefined, { viewer: admin });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film" } });
  assert.equal(response.status, 201);
  assert.deepEqual(harness.added.map((job) => job.ownerUserId), [ADA], "the job records who asked for it");
});

test("POST /api/downloads accepts an explicit target and queues it with the job", async (t) => {
  const harness = await mount(undefined, { libraries: [library("lib_movies", "movie")] });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", {
    method: "POST",
    body: { title: "Film", target: { libraryId: "lib_movies", subfolder: "Kino", layout: "flat" } },
  });
  assert.equal(response.status, 201);
  assert.deepEqual(harness.added[0]?.settings, { subfolder: "Kino", layout: "flat", libraryId: "lib_movies", explicit: true });
});

test("an explicit folder keeps its name as it is on disk", async (t) => {
  const harness = await mount(undefined, { libraries: [library("lib_movies", "movie")] });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", {
    method: "POST",
    body: { title: "Film", target: { libraryId: "lib_movies", subfolder: "Sci-Fi  Classics" } },
  });
  assert.equal(response.status, 201);
  assert.equal(harness.added[0]?.settings?.subfolder, "Sci-Fi  Classics");
});

test("POST /api/downloads refuses an unusable explicit target and queues nothing", async (t) => {
  const cases: Array<{ library?: LibraryRecord; target: unknown; key: string }> = [
    { target: { libraryId: "lib_missing" }, key: "err.libraryNotFound" },
    { target: { libraryId: "" }, key: "err.invalidDownloadTarget" },
    { target: "nope", key: "err.invalidDownloadTarget" },
    { library: library("lib_shows", "series"), target: { libraryId: "lib_shows" }, key: "err.libraryTypeMismatch" },
    { library: library("lib_off", "movie", { enabled: false }), target: { libraryId: "lib_off" }, key: "err.libraryNotWritable" },
    { library: library("lib_ro", "movie", { readOnly: true }), target: { libraryId: "lib_ro" }, key: "err.libraryNotWritable" },
    { library: library("lib_away", "movie", { unreachable: true }), target: { libraryId: "lib_away" }, key: "err.libraryNotWritable" },
    { library: library("lib_movies", "movie"), target: { libraryId: "lib_movies", subfolder: ".." }, key: "err.subfolderDots" },
    { library: library("lib_movies", "movie"), target: { libraryId: "lib_movies", subfolder: "Nowhere" }, key: "err.targetFolderMissing" },
  ];
  for (const [index, item] of cases.entries()) {
    const harness = await mount(undefined, { libraries: item.library ? [item.library] : [] });
    t.after(harness.close);
    const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film", target: item.target } });
    assert.equal(response.status, 400, `case ${index}`);
    assert.equal(await keyOf(response), item.key, `case ${index}`);
    assert.deepEqual(harness.added, [], `case ${index} queues nothing`);
  }
});

test("a nested download target follows what its owner may see, and their job stays listed", async (t) => {
  const parent = library("lib_d10ad10a", "movie", { visibleTo: [BOB] });
  mkdirSync(path.join(parent.root, "Nested"), { recursive: true });
  const nestedRoot = path.join(parent.root, "Nested");
  const hiddenNested = library("lib_d20ad20a", "movie", { root: nestedRoot });
  const visibleNested = library("lib_d20ad20a", "movie", { root: nestedRoot, visibleTo: [BOB] });
  const nestedHidden = (nested: LibraryRecord) =>
    (record: LibraryRecord, relative: string, viewer: { id: string; role: "admin" | "user" } | undefined) =>
      record.id === parent.id && relative.startsWith("Nested")
      && viewer?.role !== "admin" && !(nested.visibleTo ?? []).includes(viewer?.id ?? "");

  const denied = await mount(undefined, {
    viewer: ordinary,
    libraries: [parent, hiddenNested],
    jobs: [{ id: "job-hidden", ownerUserId: BOB, target: `${parent.id}/Nested/Film.mkv` }],
    nestedHidden: nestedHidden(hiddenNested),
  });
  t.after(denied.close);
  const refused = await api(denied.base, "/api/downloads", {
    method: "POST",
    body: { title: "Film", target: { libraryId: parent.id, subfolder: "Nested" } },
  });
  const missing = await api(denied.base, "/api/downloads", {
    method: "POST",
    body: { title: "Film", target: { libraryId: parent.id, subfolder: "Missing" } },
  });
  assert.equal(refused.status, missing.status);
  assert.equal(await keyOf(refused), await keyOf(missing));
  assert.deepEqual(denied.added, []);
  // The owner's own row stays where they can remove it; the queue refuses to run it.
  const deniedList = await (await api(denied.base, "/api/downloads")).json() as { jobs: Array<{ id: string }> };
  assert.deepEqual(deniedList.jobs.map((job) => job.id), ["job-hidden"]);

  const allowed = await mount(undefined, {
    viewer: ordinary,
    libraries: [parent, visibleNested],
    jobs: [{ id: "job-visible", ownerUserId: BOB, target: `${parent.id}/Nested/Film.mkv` }],
    nestedHidden: nestedHidden(visibleNested),
  });
  t.after(allowed.close);
  const accepted = await api(allowed.base, "/api/downloads", {
    method: "POST",
    body: { title: "Film", target: { libraryId: parent.id, subfolder: "Nested" } },
  });
  assert.equal(accepted.status, 201);
  assert.equal(allowed.added[0]?.settings?.subfolder, "Nested");

  const listed = await (await api(allowed.base, "/api/downloads")).json() as { jobs: Array<{ id: string }> };
  assert.deepEqual(listed.jobs.map((job) => job.id), ["job-visible"]);
});

test("a library invisible to the caller answers exactly like one that does not exist", async (t) => {
  const harness = await mount(undefined, { viewer: ordinary, libraries: [library("lib_private", "movie", { visibleTo: [] })] });
  t.after(harness.close);
  const invisible = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film", target: { libraryId: "lib_private" } } });
  const missing = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film", target: { libraryId: "lib_nope" } } });
  assert.equal(invisible.status, 400);
  assert.equal(invisible.status, missing.status);
  const invisibleBody = await invisible.json() as { messageKey?: string };
  assert.deepEqual(invisibleBody, await missing.json(), "the two answers give nothing away");
  assert.equal(invisibleBody.messageKey, "err.libraryNotFound");
  assert.deepEqual(harness.added, []);
});

test("POST /api/downloads refuses an explicit target for an account without the library permission", async (t) => {
  const harness = await mount(undefined, { viewer: denied, libraries: [library("lib_movies", "movie")] });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film", target: { libraryId: "lib_movies" } } });
  assert.equal(response.status, 403);
  assert.equal(await keyOf(response), "err.downloadLibraryNotAllowed");
  assert.deepEqual(harness.added, []);
});

test("POST /api/downloads/bulk stores an explicit target in the selection", async (t) => {
  const harness = await mount(undefined, { libraries: [library("lib_shows", "series", { visibleTo: [] })] });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show", episodes: episodes(1),
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      target: { libraryId: "lib_shows", subfolder: "S", layout: "flat" },
    },
  });
  assert.equal(response.status, 201);
  assert.deepEqual(harness.pending[0]?.selection?.targetSettings, { subfolder: "S", layout: "flat", libraryId: "lib_shows", explicit: true });
});

test("catalogue bulk commit skips an episode already in its target and reports ordered results", async (t) => {
  const shows = library("lib_bulk_commit", "series", { visibleTo: [ADA] });
  mkdirSync(path.join(shows.root, "Show", "01 serie"), { recursive: true });
  writeFileSync(path.join(shows.root, "Show", "01 serie", "Show - S01E02.mkv"), "");
  const harness = await mount([cataloguePrepareAddon(shows.id)], { libraries: [shows] });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      episodes: [
        { id: "ep-1", season: 1, episode: 1 },
        { id: "ep-2", season: 1, episode: 2 },
        { season: 1, episode: 3 },
      ],
    },
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    added: 1,
    skipped: 2,
    results: [
      { id: "ep-1", outcome: "queued" },
      { id: "ep-2", outcome: "inTarget" },
      { id: "", outcome: "invalid" },
    ],
  });
  assert.deepEqual(harness.pending.map((pending) => pending.videoId), ["ep-1"]);
});

test("catalogue bulk sends 24 episodes through one admission batch in request order", async (t) => {
  const shows = library("lib_bulk_batch", "series", { visibleTo: [ADA] });
  mkdirSync(path.join(shows.root, "Show", "01 serie"), { recursive: true });
  writeFileSync(path.join(shows.root, "Show", "01 serie", "Show - S01E02.mkv"), "");
  const harness = await mount([cataloguePrepareAddon(shows.id)], { libraries: [shows] });
  t.after(harness.close);
  const requestEpisodes = Array.from({ length: 24 }, (_, index) => index === 22
    ? { season: 1, episode: 23 }
    : { id: `ep-${index}`, season: 1, episode: index + 1 });

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      episodes: requestEpisodes,
    },
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const body = JSON.parse(text) as { added: number; skipped: number; results: Array<{ id: string; outcome: string }> };
  assert.equal(body.added, 22);
  assert.equal(body.skipped, 2);
  assert.deepEqual(body.results[1], { id: "ep-1", outcome: "inTarget" });
  assert.deepEqual(body.results[22], { id: "", outcome: "invalid" });
  assert.equal(harness.pendingBatches.length, 1);
  assert.deepEqual(
    harness.pendingBatches[0]?.map((request) => request.source.videoId),
    requestEpisodes.flatMap((episode, index) => "id" in episode && index !== 1 ? [episode.id] : []),
  );
});

test("POST /api/downloads/bulk refuses an unusable explicit target and queues nothing", async (t) => {
  const harness = await mount(undefined, { libraries: [] });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show", episodes: episodes(1),
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
      target: { libraryId: "lib_missing" },
    },
  });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.libraryNotFound");
  assert.deepEqual(harness.pending, []);
});

test("POST /api/downloads refuses a default library the account cannot see, and creates no job", async (t) => {
  const hidden = library("lib_private", "movie", { visibleTo: [] });
  const harness = await mount([streamAddon("stream-addon")], { viewer: ordinary, libraries: [hidden], defaultLibrary: hidden });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film" } });
  assert.equal(response.status, 403, "the job is refused at the door, not queued and paused");
  assert.equal(await keyOf(response), "err.downloadLibraryNotAllowed");
  assert.deepEqual(harness.added, [], "nothing is queued");
});

test("POST /api/downloads accepts a visible writable default library and the queue's own check agrees", async (t) => {
  const visible = library("lib_movies", "movie", { visibleTo: [BOB] });
  const harness = await mount([streamAddon("stream-addon")], { viewer: ordinary, libraries: [visible], defaultLibrary: visible });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Film" } });
  assert.equal(response.status, 201);
  assert.deepEqual(harness.added[0]?.settings, { subfolder: "", layout: "structured" });
  // The job the queue builds resolves the same library; its own owner-bound check lets it run.
  assert.equal(ownerMayDownload({ owner: ordinary, addons: [], libraries: [visible] }, { stream: {}, libraryId: visible.id }), true,
    "the queue's first check does not pause the job");
});

test("POST /api/downloads/bulk refuses a default library the account cannot see and queues nothing", async (t) => {
  const hidden = library("lib_private", "series", { visibleTo: [] });
  const harness = await mount([streamAddon("stream-addon", { allowedUsers: [BOB] })], { viewer: ordinary, libraries: [hidden], defaultLibrary: hidden });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: { title: "Show", episodes: episodes(1), selection: { addonKeys: ["stream-addon"], audioLanguage: "en" } },
  });
  assert.equal(response.status, 403);
  assert.equal(await keyOf(response), "err.downloadLibraryNotAllowed");
  assert.deepEqual(harness.pending, [], "nothing is queued");
});

test("POST /api/downloads/bulk reads the door's kind from the job it builds, not the body's metaType", async (t) => {
  const movieLib = library("lib_movie", "movie", { visibleTo: [BOB] });
  // The series default the queue resolves for every bulk job; the account may not see it.
  const seriesLib = library("lib_series", "series", { visibleTo: [] });
  const byKind = (kind: "movie" | "series") => (kind === "movie" ? movieLib : seriesLib);
  const harness = await mount([streamAddon("stream-addon", { allowedUsers: [BOB] })], { viewer: ordinary, libraries: [movieLib, seriesLib], defaultLibrary: byKind });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      // The body claims a film, but every job this route adds is an episode: the queue reads
      // it as a series, so the door has to check the series default.
      media: { id: "tt1", metaType: "movie" },
      episodes: episodes(1),
      selection: { addonKeys: ["stream-addon"], audioLanguage: "en" },
    },
  });
  assert.equal(response.status, 403, "the queue's series default decides, not the body's claim");
  assert.equal(await keyOf(response), "err.downloadLibraryNotAllowed");
  assert.deepEqual(harness.pending, [], "nothing is queued");
});

const remoteLibraryRecord = {
  id: `rlib_${"a".repeat(32)}`, connectionId: `mconn_${"b".repeat(32)}`, remoteId: "remote-1",
  name: "Remote Movies", type: "movie", enabled: true, order: 0, allowedUsers: [],
  showOnHome: true, showInContinueWatching: true,
};

const remoteConnectionRecord = {
  id: `mconn_${"b".repeat(32)}`, provider: "jellyfin", name: "Home", baseUrl: "http://media.example",
  allowLan: false, allowLoopback: false, serverId: "server-1", accountId: "account-1",
  enabled: true, generation: 1, secretRef: `msecret_${"c".repeat(32)}`, addedAt: "2026-01-01T00:00:00.000Z",
};

const remoteReference: RemoteDownloadReference = {
  schemaVersion: 1, ownerUserId: ADA, connectionId: remoteConnectionRecord.id, libraryId: remoteLibraryRecord.id,
  generation: 1, provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1", mediaSourceId: "v1",
};

test("POST /api/downloads derives the durable handle from the sealed source, never from the body", async (t) => {
  const sealed = { url: "media-server:forged", name: "Movie.mkv" } as StreamItem;
  const local = library("lib_movies", "movie");
  const harness = await mount([streamAddon("stream-addon")], {
    viewer: admin, libraries: [local], source: sealed, downloadReference: remoteReference,
    connections: [remoteConnectionRecord], remoteLibraries: [remoteLibraryRecord],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", {
    method: "POST",
    body: {
      title: "Movie",
      // A body that names its own reference must be ignored: the route mints the handle itself.
      remoteDownload: { ...remoteReference, ownerUserId: BOB },
    },
  });
  assert.equal(response.status, 201, await response.text());
  assert.deepEqual(harness.references.map((entry) => entry.owner.userId), [ADA], "the handle is captured for the session's own owner");
  assert.deepEqual(harness.references[0]?.stream, sealed, "the handle is derived from the sealed source the request resolved");
  assert.deepEqual(harness.added[0]?.remoteDownload, remoteReference, "the queue receives the minted handle");
  assert.equal(harness.added[0]?.stream, sealed, "the queue receives the sealed source, which it scrubs itself");
});

test("POST /api/downloads refuses a remote source the sources service will not mint a handle for", async (t) => {
  const sealed = { url: "media-server:forged" } as StreamItem;
  const local = library("lib_movies", "movie");
  const harness = await mount([streamAddon("stream-addon")], {
    viewer: admin, libraries: [local], source: sealed,
    downloadReference: async () => { throw new AppError("This library is read-only.", "library.readOnly", 403); },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 403);
  assert.equal(await keyOf(response), "library.readOnly");
  assert.deepEqual(harness.added, [], "a forged sealed source is never queued");
});

test("a remote original can never be pinned as a remote library target", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", {
    method: "POST",
    body: { title: "Movie", target: { libraryId: `rlib_${"e".repeat(32)}` } },
  });
  assert.equal(response.status, 403);
  assert.equal(await keyOf(response), "library.readOnly");
});

test("a bad, hidden or read-only target is refused before any provider call", async (t) => {
  const visible = library("lib_visible", "movie", { visibleTo: [BOB] });
  const hidden = library("lib_hidden", "movie", { visibleTo: [] });
  const readOnly = library("lib_readonly", "movie", { visibleTo: [BOB], readOnly: true });
  for (const target of [
    { libraryId: `rlib_${"e".repeat(32)}` },
    { libraryId: hidden.id },
    { libraryId: readOnly.id },
  ]) {
    const harness = await mount([streamAddon("stream-addon")], {
      viewer: ordinary, libraries: [visible, hidden, readOnly], source: { url: "media-server:forged" } as StreamItem,
      downloadReference: remoteReference, connections: [remoteConnectionRecord], remoteLibraries: [remoteLibraryRecord],
    });
    t.after(harness.close);
    const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie", target } });
    assert.ok(response.status >= 400, `target ${JSON.stringify(target)} is refused`);
    assert.deepEqual(harness.references, [], "an invalid destination never contacts the provider");
    assert.deepEqual(harness.added, [], "and nothing is queued");
  }
});

test("a withdrawal while the handle is minted queues nothing", async (t) => {
  const local = library("lib_movies", "movie");
  const harness = await mount([streamAddon("stream-addon")], {
    viewer: admin, libraries: [local], source: { url: "media-server:forged", name: "Movie.mkv" } as StreamItem,
    downloadReference: remoteReference, connections: [remoteConnectionRecord], remoteLibraries: [remoteLibraryRecord],
    withdrawOnReference: denied,
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 403, "the right is read again after the async proof");
  assert.equal(harness.references.length, 1, "the handle was minted, then the withdrawal was seen");
  assert.deepEqual(harness.added, [], "nothing is queued");
  assert.deepEqual(harness.titles, [], "and no metadata is written");
});

test("a withdrawal during admission writes no metadata", async (t) => {
  const local = library("lib_movies", "movie");
  const harness = await mount([streamAddon("stream-addon")], {
    viewer: admin, libraries: [local], source: { url: "media-server:forged", name: "Movie.mkv" } as StreamItem,
    downloadReference: remoteReference, connections: [remoteConnectionRecord], remoteLibraries: [remoteLibraryRecord],
    withdrawOnAdd: denied,
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 403, "the right is read once more before the metadata write");
  assert.equal(harness.added.length, 1, "the queue was asked before the second withdrawal was seen");
  assert.deepEqual(harness.titles, [], "no title metadata is written for a withdrawn right");
});


test("a remote copy with no local destination does not contact its provider", async (t) => {
  const harness = await mount([], {
    viewer: admin, libraries: [], source: { url: "media-server:forged", name: "Movie.mkv" } as StreamItem,
    downloadReference: remoteReference,
    connections: [remoteConnectionRecord], remoteLibraries: [remoteLibraryRecord],
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 400);
  assert.equal(harness.references.length, 0);
  assert.deepEqual(harness.added, []);
});

/** A sealed original the session could genuinely hold, so the route reads its remote library off
 *  the address itself rather than off anything the request body says. */
const sealedNative = (libraryId = remoteLibraryRecord.id, copyKind?: "movie" | "series"): StreamItem => ({
  url: sealRemoteContent({
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
    connectionId: remoteConnectionRecord.id, libraryId, generation: 1, mediaSourceId: "v1",
    ...(copyKind === undefined ? {} : { copyKind }),
    owner: { userId: BOB, sid: "sid-bob", expiresAt: Number.MAX_SAFE_INTEGER, secretStamp: "d".repeat(64) },
  }),
  name: "Movie.2020.mkv",
});

/** A remote library Bob is granted, so the owner-bound queue check can pass for him. */
const remoteLibraryOfType = (type: "movie" | "series" | "mixed", over: Record<string, unknown> = {}) =>
  ({ ...remoteLibraryRecord, type, allowedUsers: [BOB], ...over });

const rulesProfile = () => {
  const balanced = RULE_PRESETS.find((preset) => preset.id === SOURCE_PROFILE_IDS.balanced)!;
  return {
    id: balanced.id,
    revision: 1,
    template: balanced.template,
    nameKey: balanced.nameKey,
    parameters: balanced.rules,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
};

let remoteBulkLibrarySequence = 0;

const remoteBulkMount = async (options: {
  catalogueId?: string;
  episodes: Array<{ itemId: string; name: string; season?: number; episode?: number; premiereDate?: string }>;
  complete?: boolean;
  errorKey?: string;
  remote?: Record<string, unknown>;
  now?: () => number;
  activeEpisodeIn?: (input: { type: string; videoId: string; libraryId: string; seriesFolder: string; season: number; episode: number }) => boolean;
  pendingOutcomes?: Array<"queued" | "alreadyQueued" | "presentLocally" | "unresolved">;
}) => {
  const shows = library(`lib_${(++remoteBulkLibrarySequence).toString(16).padStart(8, "0")}`, "series", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary,
    libraries: [shows],
    profiles: [rulesProfile()],
    connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("series", options.remote)],
    seriesBulk: {
      name: "Show",
      ...(options.catalogueId === undefined ? {} : { catalogueId: options.catalogueId }),
      episodes: options.episodes,
      complete: options.complete ?? true,
      ...(options.errorKey === undefined ? {} : { errorKey: options.errorKey }),
    },
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.activeEpisodeIn === undefined ? {} : { activeEpisodeIn: options.activeEpisodeIn }),
    ...(options.pendingOutcomes === undefined ? {} : { pendingOutcomes: options.pendingOutcomes }),
  });
  return { harness, shows };
};

test("remote bulk prepare classifies every in-scope episode and derives catalogue ids", async (t) => {
  const { harness, shows } = await remoteBulkMount({
    catalogueId: "tt-show",
    episodes: [
      { itemId: "remote-1", name: "Episode 1", season: 1, episode: 1 },
      { itemId: "remote-2", name: "Episode 2", season: 1, episode: 2, premiereDate: "2026-02-01T00:00:00.000Z" },
      { itemId: "remote-3", name: "Episode 3", season: 1, episode: 3 },
      { itemId: "remote-4", name: "Unnumbered", season: 1 },
      { itemId: "remote-5", name: "Episode 5", season: 2, episode: 1 },
    ],
    now: () => Date.parse("2026-01-15T00:00:00.000Z"),
  });
  t.after(harness.close);
  mkdirSync(path.join(shows.root, "Show", "01 serie"), { recursive: true });
  writeFileSync(path.join(shows.root, "Show", "01 serie", "Show - S01E03.mkv"), "");

  const response = await api(harness.base, "/api/downloads/bulk/prepare", {
    method: "POST",
    body: {
      title: "Show",
      scope: "season",
      season: 1,
      selection: profileSelection(SOURCE_PROFILE_IDS.balanced),
      origin: {
        kind: "remote",
        libraryId: remoteLibraryRecord.id,
        seriesItemId: "series-1",
      },
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    origin: "remote",
    series: { title: "Show", catalogueId: "tt-show" },
    target: { libraryId: shows.id, libraryName: shows.name },
    episodes: [
      { id: "tt-show:1:1", season: 1, episode: 1, title: "Episode 1", remoteItemId: "remote-1", status: "ready" },
      { id: "tt-show:1:2", season: 1, episode: 2, title: "Episode 2", remoteItemId: "remote-2", status: "unreleased" },
      { id: "tt-show:1:3", season: 1, episode: 3, title: "Episode 3", remoteItemId: "remote-3", status: "inTarget" },
      { id: "remote-item:rlib_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:remote-4", season: 1, title: "Unnumbered", remoteItemId: "remote-4", status: "unnumbered" },
    ],
    listing: { complete: true },
  });
  assert.equal(harness.seriesBulkCalls.length, 1);
  assert.equal(harness.seriesBulkCalls[0]?.seriesItemId, "series-1");
});

test("remote bulk prepare uses TMDB identity and a synthetic id without a series identity", async (t) => {
  for (const [catalogueId, expected] of [
    ["tmdb:42", "tmdb:42:1:1"],
    [undefined, `remote-item:${remoteLibraryRecord.id}:remote-1`],
  ] as const) {
    const { harness } = await remoteBulkMount({
      ...(catalogueId === undefined ? {} : { catalogueId }),
      episodes: [{ itemId: "remote-1", name: "Episode 1", season: 1, episode: 1 }],
    });
    try {
      const response = await api(harness.base, "/api/downloads/bulk/prepare", {
        method: "POST",
        body: {
          title: "Show",
          scope: "season",
          season: 1,
          selection: profileSelection(SOURCE_PROFILE_IDS.balanced),
          origin: { kind: "remote", libraryId: remoteLibraryRecord.id, seriesItemId: "series-1" },
        },
      });
      assert.equal(response.status, 200);
      const body = await response.json() as { episodes: Array<{ id: string }> };
      assert.equal(body.episodes[0]?.id, expected);
    } finally {
      await harness.close();
    }
  }
});

test("remote bulk prepare never presents a partial listing as complete", async (t) => {
  const { harness } = await remoteBulkMount({
    catalogueId: "tt-show",
    episodes: [{ itemId: "remote-1", name: "Episode 1", season: 1, episode: 1 }],
    complete: false,
    errorKey: "err.bulkEpisodeListIncomplete",
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk/prepare", {
    method: "POST",
    body: {
      title: "Show",
      scope: "series",
      selection: profileSelection(SOURCE_PROFILE_IDS.balanced),
      origin: { kind: "remote", libraryId: remoteLibraryRecord.id, seriesItemId: "series-1" },
    },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { listing: unknown; episodes: Array<{ id: string }> };
  assert.deepEqual(body.listing, { complete: false, errorKey: "err.bulkEpisodeListIncomplete" });
  assert.deepEqual(body.episodes.map((episode) => episode.id), ["tt-show:1:1"]);
});

test("remote bulk commit ignores client ids and carries the stored connection and restricted admission", async (t) => {
  const shows = library(`lib_${(++remoteBulkLibrarySequence).toString(16).padStart(8, "0")}`, "series", { visibleTo: [BOB] });
  mkdirSync(path.join(shows.root, "Show", "01 serie"), { recursive: true });
  writeFileSync(path.join(shows.root, "Show", "01 serie", "Show - S01E02.mkv"), "");
  const harness = await mount([], {
    viewer: ordinary,
    libraries: [shows],
    profiles: [rulesProfile()],
    connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("series")],
    seriesBulk: { name: "Show", catalogueId: "tt-show", episodes: [], complete: true },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      type: "series",
      selection: profileSelection(SOURCE_PROFILE_IDS.balanced),
      origin: { kind: "remote", libraryId: remoteLibraryRecord.id, seriesItemId: "series-1" },
      episodes: [
        { id: "client-says-this", remoteItemId: "remote-1", season: 1, episode: 1 },
        { id: "ignored", remoteItemId: "remote-2", season: 1, episode: 2 },
        { season: 1, episode: 3 },
        { id: "ignored-too", remoteItemId: "remote-3", season: 1, episode: 4 },
      ],
    },
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    added: 2,
    skipped: 2,
    results: [
      { id: "tt-show:1:1", outcome: "queued" },
      { id: "tt-show:1:2", outcome: "inTarget" },
      { id: "", outcome: "invalid" },
      { id: "tt-show:1:4", outcome: "queued" },
    ],
  });
  assert.deepEqual(harness.pending.map((pending) => pending.videoId), ["tt-show:1:1", "tt-show:1:4"]);
  assert.deepEqual(harness.pending.map((pending) => pending.remoteItem), [
    { libraryId: remoteLibraryRecord.id, connectionId: remoteConnectionRecord.id, itemId: "remote-1" },
    { libraryId: remoteLibraryRecord.id, connectionId: remoteConnectionRecord.id, itemId: "remote-3" },
  ]);
  assert.ok(harness.pending.every((pending) =>
    JSON.stringify(pending.sourceAdmission?.providerKeys) === JSON.stringify([`remote:${remoteLibraryRecord.id}`])));
  // A commit reads only the series row for its identity; it never walks the episode pages again.
  assert.deepEqual(harness.seriesBulkCalls, []);
  assert.equal(harness.seriesIdentityCalls.length, 1);
  assert.ok(harness.pending.every((pending) => pending.media?.id === "tt-show"));
});

test("remote bulk sends 24 episodes through one admission batch in request order", async (t) => {
  const { harness, shows } = await remoteBulkMount({
    catalogueId: "tt-show",
    episodes: [],
  });
  t.after(harness.close);
  mkdirSync(path.join(shows.root, "Show", "01 serie"), { recursive: true });
  writeFileSync(path.join(shows.root, "Show", "01 serie", "Show - S01E02.mkv"), "");
  const requestEpisodes = Array.from({ length: 24 }, (_, index) => index === 22
    ? { season: 1, episode: 23 }
    : { remoteItemId: `remote-${index + 1}`, season: 1, episode: index + 1 });

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      type: "series",
      selection: profileSelection(SOURCE_PROFILE_IDS.balanced),
      origin: { kind: "remote", libraryId: remoteLibraryRecord.id, seriesItemId: "series-1" },
      episodes: requestEpisodes,
    },
  });
  const text = await response.text();
  assert.equal(response.status, 201, text);
  const body = JSON.parse(text) as { added: number; skipped: number; results: Array<{ id: string; outcome: string }> };
  assert.equal(body.added, 22);
  assert.equal(body.skipped, 2);
  assert.deepEqual(body.results[1], { id: "tt-show:1:2", outcome: "inTarget" });
  assert.deepEqual(body.results[22], { id: "", outcome: "invalid" });
  assert.equal(harness.pendingBatches.length, 1);
  assert.deepEqual(
    harness.pendingBatches[0]?.map((request) => request.source.videoId),
    requestEpisodes.flatMap((episode, index) => "remoteItemId" in episode && index !== 1 ? [`tt-show:1:${index + 1}`] : []),
  );
});

test("remote bulk commit maps every admission outcome into ordered results", async (t) => {
  const { harness } = await remoteBulkMount({
    catalogueId: "tt-show",
    episodes: [],
    pendingOutcomes: ["alreadyQueued", "presentLocally", "unresolved", "queued"],
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Show",
      type: "series",
      selection: profileSelection(SOURCE_PROFILE_IDS.balanced),
      origin: { kind: "remote", libraryId: remoteLibraryRecord.id, seriesItemId: "series-1" },
      episodes: Array.from({ length: 4 }, (_, index) => ({
        remoteItemId: `remote-${index + 1}`,
        season: 1,
        episode: index + 1,
      })),
    },
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    added: 1,
    skipped: 3,
    results: [
      { id: "tt-show:1:1", outcome: "alreadyQueued" },
      { id: "tt-show:1:2", outcome: "presentLocally" },
      { id: "tt-show:1:3", outcome: "unresolved" },
      { id: "tt-show:1:4", outcome: "queued" },
    ],
  });
});

test("remote bulk refuses a library the rules profile does not allow", async (t) => {
  const harness = await mount([], {
    viewer: ordinary,
    libraries: [library("lib_remote_forbidden", "series", { visibleTo: [BOB] })],
    profiles: [rulesProfile()],
    connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("series", { allowedUsers: [] })],
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads/bulk/prepare", {
    method: "POST",
    body: {
      title: "Show",
      scope: "season",
      season: 1,
      selection: profileSelection(SOURCE_PROFILE_IDS.balanced),
      origin: { kind: "remote", libraryId: remoteLibraryRecord.id, seriesItemId: "series-1" },
    },
  });
  assert.equal(response.status, 400);
  assert.equal(await keyOf(response), "err.bulkRemoteNotInRules");
  assert.deepEqual(harness.seriesBulkCalls, []);
});

test("a remote-only rules profile queues a film without an addon", async (t) => {
  const balanced = RULE_PRESETS.find((preset) => preset.id === SOURCE_PROFILE_IDS.balanced)!;
  const harness = await mount([], {
    viewer: ordinary,
    profiles: [{
      id: balanced.id,
      revision: 1,
      template: balanced.template,
      nameKey: balanced.nameKey,
      parameters: balanced.rules,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }],
    connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("movie")],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads/bulk", {
    method: "POST",
    body: {
      title: "Heat",
      type: "movie",
      episodes: [{ id: "tt-film" }],
      media: { id: "tt-film", metaType: "movie" },
      selection: profileSelection(balanced.id),
    },
  });
  assert.equal(response.status, 201, await response.text());
  assert.equal(harness.pending.length, 1);
  assert.equal(harness.pending[0]?.type, "movie");
  assert.deepEqual(harness.pending[0]?.selection?.addonKeys, []);
  assert.deepEqual(harness.pending[0]?.sourceAdmission?.providerKeys, [`remote:${remoteLibraryRecord.id}`]);
});

const bobReference: RemoteDownloadReference = { ...remoteReference, ownerUserId: BOB };

const destinationOf = (harness: Harness) => harness.added[0]?.settings;

/** The two per-kind rules a remote library stores, in the shape the editor saves them. */
const storedRule = (movie: Partial<DownloadTargetSettings> = {}, series: Partial<DownloadTargetSettings> = {}) => ({
  movie: { subfolder: "", layout: "structured" as const, ...movie },
  series: { subfolder: "", layout: "structured" as const, ...series },
});

/** A local library that is hidden, read-only or gone, so a stored destination can be pointed at a
 *  library the admission must refuse. */
const brokenDestinations: Array<[string, (entry: LibraryRecord) => LibraryRecord | undefined]> = [
  ["hidden", (entry) => ({ ...entry, visibleTo: [] })],
  ["read-only", (entry) => ({ ...entry, visibleTo: [BOB], readOnly: true })],
  ["gone", () => undefined],
];

test("a stored rule captures its library, subfolder and layout, and a folder that does not exist yet is fine", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [films], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    // The folder "Filmy/2024" is not on disk: an addon rule's folder is created by the queue, so a
    // copy without a manual pick must not treat it as an already-existing directory.
    remoteLibraries: [remoteLibraryOfType("movie", { downloadSettings: storedRule({ subfolder: "Filmy/2024", layout: "flat", libraryId: films.id }) })],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 201, await response.text());
  assert.deepEqual(destinationOf(harness), { subfolder: "Filmy/2024", layout: "flat", libraryId: films.id });
  assert.equal(destinationOf(harness)?.explicit, undefined, "an automatic destination is not a manual pick");
});

test("an episode copies with the series rule, structured and subfoldered", async (t) => {
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [shows], source: sealedNative(),
    media: { kind: "episode", title: "The Show", season: 1, episode: 2 },
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("series", { downloadSettings: storedRule({}, { subfolder: "Serialy", layout: "structured", libraryId: shows.id }) })],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Episode" } });
  assert.equal(response.status, 201, await response.text());
  assert.deepEqual(destinationOf(harness), { subfolder: "Serialy", layout: "structured", libraryId: shows.id });
});

test("a mixed remote library's stored rule follows the item's own kind", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const rules = storedRule({ subfolder: "Filmy", layout: "flat", libraryId: films.id }, { subfolder: "Serialy", layout: "structured", libraryId: shows.id });
  const movie = await mount([], {
    viewer: ordinary, libraries: [films, shows], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("mixed", { downloadSettings: rules })],
  });
  t.after(movie.close);
  const movieResponse = await api(movie.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(movieResponse.status, 201, await movieResponse.text());
  assert.deepEqual(destinationOf(movie), { subfolder: "Filmy", layout: "flat", libraryId: films.id }, "a film takes the movie slot");

  const episode = await mount([], {
    viewer: ordinary, libraries: [films, shows], source: sealedNative(),
    media: { kind: "episode", title: "The Show", season: 1, episode: 2 },
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("mixed", { downloadSettings: rules })],
  });
  t.after(episode.close);
  const episodeResponse = await api(episode.base, "/api/downloads", { method: "POST", body: { title: "Episode" } });
  assert.equal(episodeResponse.status, 201, await episodeResponse.text());
  assert.deepEqual(destinationOf(episode), { subfolder: "Serialy", layout: "structured", libraryId: shows.id }, "an episode takes the series slot");
});

for (const [label, shape] of brokenDestinations) {
  test(`a stored rule whose library is ${label} is refused before the provider is contacted`, async (t) => {
    const configured = `lib_${"a".repeat(8)}`;
    const stored = shape(library(configured, "movie", { visibleTo: [BOB] }));
    const harness = await mount([], {
      viewer: ordinary, libraries: [...(stored ? [stored] : []), library("lib_fallback", "movie", { visibleTo: [BOB] })],
      source: sealedNative(), downloadReference: bobReference, connections: [remoteConnectionRecord],
      remoteLibraries: [remoteLibraryOfType("movie", { downloadSettings: storedRule({ subfolder: "X", libraryId: configured }) })],
    });
    t.after(harness.close);

    const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
    assert.ok(response.status >= 400, `the stored ${label} rule library is refused`);
    assert.deepEqual(harness.references, [], "no provider was contacted before the refusal");
    assert.deepEqual(harness.added, [], "and nothing is substituted for the unusable destination");
  });
}

test("the queue captures the resolved rule, so a later change cannot move the copy", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const other = library("lib_other", "movie", { visibleTo: [BOB] });
  const record = remoteLibraryOfType("movie", { downloadSettings: storedRule({ subfolder: "Filmy", layout: "flat", libraryId: films.id }) }) as Record<string, unknown>;
  const harness = await mount([], {
    viewer: ordinary, libraries: [films, other], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [record],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 201, await response.text());
  const captured = destinationOf(harness)!;
  // A later edit of the stored rule is a fresh record; the captured job keeps its own copy.
  record.downloadSettings = storedRule({ subfolder: "Moved", libraryId: other.id });
  assert.deepEqual(captured, { subfolder: "Filmy", layout: "flat", libraryId: films.id });
});

test("a native copy with no target lands in the remote library's configured destination", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const other = library("lib_other", "movie", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [other, films], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("movie", { downloadLibraryId: films.id })],
    settings: { defaultMovieLibrary: other.id },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 201, await response.text());
  assert.equal(harness.assertions.length, 1, "the sealed identity was re-proved before its library was read");
  assert.equal(destinationOf(harness)?.libraryId, films.id, "the configured handle wins over the kind's default");
  assert.equal(destinationOf(harness)?.explicit, undefined, "configured subfolders use rule naming; native jobs pin the library separately");
  assert.equal(destinationOf(harness)?.layout, "structured");
  assert.equal(destinationOf(harness)?.subfolder, "");
});

test("a movie remote library with no override follows the movie default", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [shows, films], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("movie")],
    settings: { defaultMovieLibrary: films.id, defaultSeriesLibrary: shows.id },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 201, await response.text());
  assert.equal(destinationOf(harness)?.libraryId, films.id, "a movie library uses the movie default");
});

test("a series remote library with no override follows the series default", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [films, shows], source: sealedNative(),
    media: { kind: "episode", title: "The Show", season: 1, episode: 2 },
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("series")],
    settings: { defaultMovieLibrary: films.id, defaultSeriesLibrary: shows.id },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Episode" } });
  assert.equal(response.status, 201, await response.text());
  assert.equal(destinationOf(harness)?.libraryId, shows.id, "a series library uses the series default");
});

test("a mixed remote library prefers the first mixed local library, whatever the kind default is", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const box = library("lib_box", "mixed", { visibleTo: [BOB], order: 3 });
  const harness = await mount([], {
    viewer: ordinary, libraries: [box, films], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("mixed")],
    settings: { defaultMovieLibrary: films.id },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 201, await response.text());
  assert.equal(destinationOf(harness)?.libraryId, box.id, "mixed content goes to a mixed library");
});

test("an explicit target overrides the configured destination", async (t) => {
  const configured = library("lib_configured", "movie", { visibleTo: [BOB] });
  const picked = library("lib_picked", "movie", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [configured, picked], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("movie", { downloadLibraryId: configured.id })],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", {
    method: "POST", body: { title: "Movie", target: { libraryId: picked.id } },
  });
  assert.equal(response.status, 201, await response.text());
  assert.equal(destinationOf(harness)?.libraryId, picked.id, "the viewer's own choice wins");
});

test("a read-only default for the kind is passed over the way the queue already passes it over", async (t) => {
  const readOnly = library("lib_readonly", "movie", { visibleTo: [BOB], readOnly: true });
  const writable = library("lib_writable", "movie", { visibleTo: [BOB], order: 1 });
  const harness = await mount([], {
    viewer: ordinary, libraries: [readOnly, writable], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("movie")],
    settings: { defaultMovieLibrary: readOnly.id },
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 201, await response.text());
  assert.equal(destinationOf(harness)?.libraryId, writable.id, "the kind's rule skips a root no copy may be written to");
});

for (const [label, shape] of brokenDestinations) {
  test(`a configured destination that is ${label} is refused, never swapped for another library`, async (t) => {
    const configured = `lib_${"a".repeat(8)}`;
    const stored = shape(library(configured, "movie", { visibleTo: [BOB] }));
    const fallback = library("lib_fallback", "movie", { visibleTo: [BOB] });
    const harness = await mount([], {
      viewer: ordinary, libraries: [...(stored ? [stored] : []), fallback], source: sealedNative(),
      downloadReference: bobReference, connections: [remoteConnectionRecord],
      remoteLibraries: [remoteLibraryOfType("movie", { downloadLibraryId: configured })],
    });
    t.after(harness.close);

    const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
    assert.ok(response.status >= 400, `the stored ${label} destination is refused`);
    assert.deepEqual(harness.references, [], "no provider was contacted before the refusal");
    assert.deepEqual(harness.added, [], "and the fallback library is never substituted");
  });
}

test("a withdrawal while the native handle is minted leaves nothing queued", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [films], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("movie", { downloadLibraryId: films.id })],
    withdrawOnReference: denied,
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
  assert.equal(response.status, 403, "the right is read again after the async proof");
  assert.deepEqual(harness.added, [], "the resolved destination does not survive a withdrawal");
});

test("a native series copy without episode metadata still uses the series default", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [films, shows], source: sealedNative(),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("series")],
    settings: { defaultMovieLibrary: films.id, defaultSeriesLibrary: shows.id },
  });
  t.after(harness.close);
  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Episode" } });
  assert.equal(response.status, 201, await response.text());
  assert.equal(destinationOf(harness)?.libraryId, shows.id);
});

/** A mixed remote library with a distinct movie and series destination, so a forged body kind
 *  would visibly take the other slot. */
const mixedRules = (films: LibraryRecord, shows: LibraryRecord) =>
  storedRule({ subfolder: "Filmy", layout: "flat", libraryId: films.id }, { subfolder: "Serialy", layout: "structured", libraryId: shows.id });

test("a proved movie cannot be pushed into the series slot by a fabricated body kind", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const rules = mixedRules(films, shows);
  assert.notEqual(rules.movie.libraryId, rules.series.libraryId, "the two slots are distinct");
  const harness = await mount([], {
    viewer: ordinary, libraries: [films, shows], source: sealedNative(remoteLibraryRecord.id, "movie"),
    media: { kind: "episode", title: "The Show", season: 1, episode: 5 },
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("mixed", { downloadSettings: rules })],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Fabricated" } });
  assert.equal(response.status, 201, await response.text());
  assert.deepEqual(destinationOf(harness), { subfolder: "Filmy", layout: "flat", libraryId: films.id }, "the proved movie kind takes the movie slot");
  assert.equal(harness.added[0]?.media?.kind, "movie", "a fabricated episode kind is normalised away");
  assert.equal(harness.added[0]?.media?.title, "The Show", "the caller's own metadata is otherwise kept");
});

test("a proved series episode takes the series slot whatever the body claims", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const rules = mixedRules(films, shows);
  for (const media of [{ kind: "movie" as const, title: "The Show" }, undefined]) {
    const harness = await mount([], {
      viewer: ordinary, libraries: [films, shows], source: sealedNative(remoteLibraryRecord.id, "series"),
      ...(media ? { media } : {}),
      downloadReference: bobReference, connections: [remoteConnectionRecord],
      remoteLibraries: [remoteLibraryOfType("mixed", { downloadSettings: rules })],
    });
    t.after(harness.close);

    const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "The Show" } });
    assert.equal(response.status, 201, await response.text());
    assert.deepEqual(destinationOf(harness), { subfolder: "Serialy", layout: "structured", libraryId: shows.id }, "the proved series kind takes the series slot");
    assert.equal(harness.added[0]?.media?.kind, "episode", "the item is queued as an episode");
    assert.equal(harness.added[0]?.media?.title, "The Show", "the episode title falls back to the body and is kept");
  }
});

test("a mixed library without a sealed kind keeps the body-based fallback", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const shows = library("lib_shows", "series", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [films, shows], source: sealedNative(),
    media: { kind: "episode", title: "The Show", season: 1, episode: 2 },
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("mixed", { downloadSettings: mixedRules(films, shows) })],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Episode" } });
  assert.equal(response.status, 201, await response.text());
  assert.deepEqual(destinationOf(harness), { subfolder: "Serialy", layout: "structured", libraryId: shows.id }, "an older seal still follows the body's kind");
});

test("an explicit target still overrides a proved mixed destination", async (t) => {
  const films = library("lib_films", "movie", { visibleTo: [BOB] });
  const box = library("lib_box", "mixed", { visibleTo: [BOB] });
  const harness = await mount([], {
    viewer: ordinary, libraries: [films, box], source: sealedNative(remoteLibraryRecord.id, "movie"),
    downloadReference: bobReference, connections: [remoteConnectionRecord],
    remoteLibraries: [remoteLibraryOfType("mixed", { downloadSettings: storedRule({ subfolder: "Filmy", libraryId: films.id }) })],
  });
  t.after(harness.close);

  const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie", target: { libraryId: box.id } } });
  assert.equal(response.status, 201, await response.text());
  assert.equal(destinationOf(harness)?.libraryId, box.id, "the viewer's own choice wins over the proved slot");
  assert.equal(destinationOf(harness)?.explicit, true, "and is marked as a manual pick");
});

for (const [label, shape] of brokenDestinations) {
  test(`a proved mixed slot whose library is ${label} is refused before the provider is proved`, async (t) => {
    const configured = `lib_${"a".repeat(8)}`;
    const stored = shape(library(configured, "movie", { visibleTo: [BOB] }));
    const harness = await mount([], {
      viewer: ordinary, libraries: [...(stored ? [stored] : []), library("lib_fallback", "movie", { visibleTo: [BOB] })],
      source: sealedNative(remoteLibraryRecord.id, "movie"), downloadReference: bobReference, connections: [remoteConnectionRecord],
      remoteLibraries: [remoteLibraryOfType("mixed", { downloadSettings: storedRule({ subfolder: "X", libraryId: configured }) })],
    });
    t.after(harness.close);

    const response = await api(harness.base, "/api/downloads", { method: "POST", body: { title: "Movie" } });
    assert.ok(response.status >= 400, `the proved ${label} slot is refused`);
    assert.deepEqual(harness.references, [], "no provider was contacted before the refusal");
    assert.deepEqual(harness.added, [], "and nothing is substituted for the unusable destination");
  });
}
