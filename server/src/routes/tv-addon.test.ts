import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import { addonInstallationSid, readAddonInstallation } from "../addon-installation.js";
import { AddonUseRegistry } from "../addon-use.js";
import { hashPassword } from "../auth.js";
import { build } from "../build.js";
import { messageKeyOf } from "../errors.js";
import { homeCatalogRowId, homeListRowId, type HomeCard, type HomeRow, type HomeRowId } from "../home.js";
import { libraryPath, libraryVisible, parseLibraryPath, type LibraryRecord } from "../libraries.js";
import { ResourceError, type ResourceOwner } from "../media-resources.js";
import { openRemoteContent, remoteSecretStamp, sealRemoteContent } from "../media-server-reference.js";
import type { MediaServerAuthority, MediaServerDetail } from "../media-server-manager.js";
import { READ_ONLY_MEDIA_CAPABILITIES, type MediaConnectionRecord, type PublicRemoteItem, type RemoteLibraryRecord } from "../media-server-types.js";
import { uiText } from "../notifications/render.js";
import type { MediaInfo } from "../probe.js";
import { restrictedMiddleware } from "../restricted.js";
import { hashRecoveryCode, totpAt, TOTP_STEP_SECONDS } from "../totp.js";
import { ForbiddenError, passwordChangeMiddleware, roleMiddleware, twoFactorSetupMiddleware } from "../roles.js";
import type { Store } from "../store.js";
import type { AddonOrders, AddonRecord, MetaItem, PublicStream, StreamItem } from "../types.js";
import type { UserRecord } from "../users.js";
import {
  AddonLookupLimiter,
  AddonMediaTickets,
  RemotePageCursors,
  addonBaseUrl,
  registerTvAddonRoutes,
  type AddonLocalCopy,
  type AddonLibraryTitle,
  type TvAddonDeps,
  type TvMediaServerDeps,
} from "./tv-addon.js";
import type { HomeBuilder, HomeOrderEntry } from "./home.js";

const ADMIN = "usr_00000001";
const ADULT = "usr_00000002";
const CHILD = "usr_00000003";
const OTHER = "usr_00000004";
const LIBRARY = "lib_00000001";
const NESTED = "lib_00000002";
const CONNECTION = "mconn_00000000000000000000000000000001";
const CONNECTION_TWO = "mconn_00000000000000000000000000000002";
const REMOTE = "rlib_00000000000000000000000000000001";
const REMOTE_TWO = "rlib_00000000000000000000000000000002";
const MOVIE_BYTES = "0123456789abcdef".repeat(2_097_152);
const POSTER_BYTES = Buffer.from("poster-bytes");
const BACKGROUND_BYTES = Buffer.from("background-bytes");

interface Active {
  sid: string;
  destroyed: boolean;
  res: { destroy(): void };
}

interface FakeState {
  users: UserRecord[];
  addons: AddonRecord[];
  addonOrders?: AddonOrders;
  libraries: LibraryRecord[];
  settings: Record<string, unknown>;
  mediaConnections: unknown[];
  remoteLibraries: unknown[];
}

interface MediaStreamCall {
  stream: StreamItem;
  owner: ResourceOwner;
}

interface GrantCall {
  playbackId: string;
  owner: ResourceOwner;
  resourceId: string;
  live?: () => boolean;
}

interface AddonCatalogCall {
  addon: AddonRecord;
  type: string;
  id: string;
  extra: { search?: string; skip: number; genre?: string };
  signal: AbortSignal;
}

interface MediaServerCalls {
  browse: Array<{ libraryId: string; query: Record<string, unknown> }>;
  detail: Array<{ libraryId: string; itemId: string }>;
  episodes: Array<{ libraryId: string; itemId: string; query: Record<string, unknown> }>;
  artwork: Array<{ libraryId: string; itemId: string; imageType: string; options: Record<string, unknown> | undefined }>;
  matched: Array<{ libraryId: string; type: string; id: string; name?: string }>;
  list: Array<{ libraryId: string; itemId: string }>;
  assertCurrent: number;
  readSubtitle: Array<{ stream: StreamItem; owner: ResourceOwner; subtitleIndex?: number; signal?: AbortSignal }>;
}

interface TitleMetaCall {
  type: string;
  id: string;
  language: string;
  viewer: { id: string; role: "admin" | "user" };
}

interface Harness {
  base: string;
  /** Password checks run under the failure record: the account and how each one ended. */
  verifiedAccounts: Array<{ userId: string; outcome: string }>;
  root: string;
  users: UserRecord[];
  addons: AddonRecord[];
  addonCatalogCalls: AddonCatalogCall[];
  titleMetaCalls: TitleMetaCall[];
  languageCalls: string[];
  imageFetches: string[];
  imageSources: Map<string, { url: string; type: string; bytes: Buffer }>;
  uiLanguages: Map<string, string>;
  addonOrder: Map<string, string[]>;
  addonOrders: Map<string, AddonOrders>;
  setInstanceAddonOrders(orders: AddonOrders | undefined): void;
  libraries: LibraryRecord[];
  mediaConnections: MediaConnectionRecord[];
  remoteLibraries: RemoteLibraryRecord[];
  settings: Record<string, unknown>;
  copies: Map<string, AddonLocalCopy[]>;
  titles: AddonLibraryTitle[];
  titleFiles: Map<string, Array<AddonLocalCopy & { season?: number; episode?: number }>>;
  artwork: Map<string, string>;
  imdbPairs: Map<string, string>;
  files: Map<string, string>;
  hidden: Set<string>;
  adminOnly: Set<string>;
  viewers: Array<string | undefined>;
  active: Set<Active>;
  destroyed: string[];
  stoppedSessions: string[];
  requireAccessCalls: number;
  requireAccessFailure?: Error;
  requireAccessFailureAfter?: number;
  /** The web runs with secure mode off: the app image proxy leaves remote addresses alone. */
  secureOff?: boolean;
  afterPersist?: () => Promise<void>;
  tickets: AddonMediaTickets;
  remoteCalls: Array<{ addons: string[]; type: string; id: string }>;
  mediaStreams: MediaStreamCall[];
  mediaGets: Array<{ resourceId: string; sid: string | undefined; scope: string }>;
  grants: GrantCall[];
  validResources: Set<string>;
  resourceStreams: Map<string, StreamItem>;
  homeOrderCalls: express.Request[];
  homeRowCalls: Array<{ req: express.Request; id: HomeRowId; options: { remote: boolean } }>;
  actAsInstallationCalls: Array<{ req: express.Request; bearer: string; user?: UserRecord }>;
  mediaServerCalls: MediaServerCalls;
  mediaServerArtwork: Map<string, { type: string; bytes: Buffer }>;
  playbackCounts: Array<{ id: string; userId: string }>;
  progress: Array<{ userId?: string; body: Record<string, unknown>; trackers?: boolean }>;
  personalData: Map<string, Record<string, unknown>>;
  addonUse: AddonUseRegistry;
  close(): Promise<void>;
}

const user = (id: string, username: string, role: "admin" | "user", over: Partial<UserRecord> = {}): UserRecord => ({
  id,
  username,
  role,
  passwordHash: "scrypt$aa$bb",
  secret: `${id}-secret`,
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: false, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const library = (id: string, visibleTo: string[] = []): LibraryRecord => ({
  id,
  name: id,
  type: "mixed",
  root: `/tmp/${id}`,
  enabled: true,
  order: 0,
  addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: false,
  ...(visibleTo.length ? { visibleTo } : {}),
});

const mediaConnection = (id: string, over: Partial<MediaConnectionRecord> = {}): MediaConnectionRecord => ({
  id,
  provider: "jellyfin",
  name: id,
  baseUrl: "http://media.example",
  allowLan: false,
  allowLoopback: false,
  serverId: `server-${id}`,
  accountId: `account-${id}`,
  enabled: true,
  generation: 1,
  secretRef: `msecret_${id.slice(-32)}`,
  addedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const remoteLibrary = (id: string, connectionId: string, over: Partial<RemoteLibraryRecord> = {}): RemoteLibraryRecord => ({
  id,
  connectionId,
  remoteId: `remote-${id}`,
  name: `Remote ${id.slice(-1)}`,
  type: "movie",
  enabled: true,
  order: 0,
  allowedUsers: [ADULT],
  showOnHome: true,
  showInContinueWatching: true,
  ...over,
});

const publicRemoteItem = (over: Partial<PublicRemoteItem> & Pick<PublicRemoteItem, "id" | "name" | "type">): PublicRemoteItem => ({
  providerIds: {},
  ...over,
});

const publicRemoteStream = (libraryId: string, itemId: string, over: Partial<PublicStream> = {}): PublicStream => ({
  sourceId: `source-${libraryId}-${itemId}`,
  stableKey: `stable-${libraryId}-${itemId}`,
  kind: "remote",
  playable: true,
  name: "Remote original",
  title: "Remote original",
  libraryId,
  libraryName: `Library ${libraryId.slice(-1)}`,
  videoFacts: { heightPixels: 1080, codec: "h264" },
  audioFacts: { codec: "eac3", channels: 6 },
  audioLanguages: ["en"],
  subtitleLanguages: ["cs"],
  behaviorHints: { filename: "remote.mkv", videoSize: 2_000_000_000 },
  subtitles: [],
  ...over,
});

const remoteSourceWithSubtitles = (
  harness: Harness,
  account: UserRecord,
  owner: ResourceOwner,
  libraryId: string,
  itemId: string,
  subtitles: Array<{ index: number; lang?: string; title?: string }>,
  over: Partial<PublicStream> = {},
): PublicStream => {
  const source = publicRemoteStream(libraryId, itemId, over);
  const connection = mediaConnection(CONNECTION);
  harness.validResources.add(source.sourceId);
  harness.resourceStreams.set(source.sourceId, {
    url: `media-server:${source.sourceId}`,
    subtitles: subtitles.map((subtitle) => ({
      url: sealRemoteContent({
        provider: connection.provider,
        serverId: connection.serverId,
        accountId: connection.accountId,
        itemId,
        connectionId: connection.id,
        libraryId,
        generation: connection.generation,
        mediaSourceId: source.stableKey,
        subtitleIndex: subtitle.index,
        owner: {
          userId: owner.userId,
          sid: owner.sid,
          expiresAt: owner.expiresAt,
          secretStamp: remoteSecretStamp(account.secret),
        },
      }),
      ...(subtitle.lang === undefined ? {} : { lang: subtitle.lang }),
      ...(subtitle.title === undefined ? {} : { title: subtitle.title }),
    })),
  });
  return source;
};

const addon = (key: string, name: string, allowedUsers: string[], manifestUrl = `https://${key}.example/manifest.json`): AddonRecord => ({
  key,
  manifestUrl,
  role: "source",
  enabled: true,
  globalSearch: true,
  allowedUsers,
  addedAt: "2026-01-01T00:00:00.000Z",
  manifest: {
    id: `id.${key}`,
    name,
    version: "1.0.0",
    resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
  },
  downloadSettings: {
    movie: { subfolder: "", layout: "flat" },
    series: { subfolder: "", layout: "flat" },
  },
});

const catalogueAddon = (
  key: string,
  name: string,
  allowedUsers: string[],
  over: Partial<AddonRecord> = {},
): AddonRecord => ({
  ...addon(key, name, allowedUsers),
  role: "both",
  manifest: {
    id: `id.${key}`,
    name,
    version: "1.0.0",
    resources: [
      "catalog",
      { name: "meta", types: ["movie"], idPrefixes: [`${key}:`] },
      { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", `${key}:`] },
    ],
    types: ["movie"],
    idPrefixes: ["tt", `${key}:`],
    catalogs: [{
      type: "movie",
      id: "popular",
      name: "Populární",
      extra: [
        { name: "genre", options: ["Akční", "Komedie"] },
        { name: "skip" },
        { name: "search" },
      ],
    }],
    ...over.manifest,
  },
  ...over,
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

const mount = async (options: {
  addonUseClock?: () => number;
  onResolveFile?: (key: string) => void;
  onImageFetch?: (id: string, signal?: AbortSignal) => Promise<void>;
  stallMedia?: boolean;
  requireAccess?: (req: express.Request) => void;
  onDestroyed?: (sid: string) => void;
  transferCheckMs?: number;
  lookups?: AddonLookupLimiter;
  sourceLookups?: AddonLookupLimiter;
  playerEvents?: AddonLookupLimiter;
  playerClock?: () => number;
  onProgress?: (position: number) => void;
  remoteArtLookups?: AddonLookupLimiter;
  remoteEpisodesDeadlineMs?: number;
  remoteStreams?: TvAddonDeps["remoteStreams"];
  localCopyFacts?: TvAddonDeps["localCopyFacts"];
  titleArtwork?: TvAddonDeps["titleArtwork"];
  addonCatalog?: TvAddonDeps["addonCatalog"];
  titleMeta?: TvAddonDeps["titleMeta"];
  tickets?: (now: () => number) => AddonMediaTickets;
  mediaServerBrowse?: TvMediaServerDeps["manager"]["browseDirectory"];
  mediaServerDetail?: TvMediaServerDeps["manager"]["itemDetail"];
  mediaServerEpisodes?: TvMediaServerDeps["manager"]["itemEpisodes"];
  mediaServerArtwork?: TvMediaServerDeps["manager"]["readArtwork"];
  mediaServerMatched?: TvMediaServerDeps["sources"]["matched"];
  mediaServerList?: TvMediaServerDeps["sources"]["list"];
  mediaServerAssertCurrent?: TvMediaServerDeps["sources"]["assertCurrent"];
  mediaServerReadSubtitle?: TvMediaServerDeps["sources"]["readSubtitle"];
  remoteLookupTimeoutMs?: number;
  immediateMatch?: boolean;
  titlesGate?: () => Promise<void>;
  filesGate?: () => Promise<void>;
  homeOrder?: HomeOrderEntry[] | ((req: express.Request) => HomeOrderEntry[]);
  homeRow?: (req: express.Request, id: HomeRowId, options: { remote: boolean }) => Promise<HomeRow | undefined>;
} = {}): Promise<Harness> => {
  const root = await mkdtemp(path.join(tmpdir(), "tv-addon-routes-"));
  const movie = path.join(root, "Heat.mkv");
  const alternate = path.join(root, "Heat.1080p.mkv");
  const mp4 = path.join(root, "Heat.mp4");
  const episodeOne = path.join(root, "Show.S01E01.mkv");
  const episode = path.join(root, "Show.S01E02.mkv");
  const secret = path.join(root, "Secret.mkv");
  const poster = path.join(root, "poster.jpg");
  const background = path.join(root, "background.jpg");
  const nestedPoster = path.join(root, "nested-poster.jpg");
  await writeFile(movie, MOVIE_BYTES);
  await writeFile(alternate, "alternate");
  await writeFile(mp4, "mp4!");
  await writeFile(episodeOne, "episode-one");
  await writeFile(episode, "episode-data");
  await writeFile(secret, "secret");
  await writeFile(poster, POSTER_BYTES);
  await writeFile(background, BACKGROUND_BYTES);
  await writeFile(nestedPoster, POSTER_BYTES);
  const users = [
    user(ADMIN, "ada", "admin"),
    user(ADULT, "bob", "user"),
    user(CHILD, "kid", "user", { child: true, catalogue: true }),
    user(OTHER, "eve", "user"),
  ];
  const libraries = [library(LIBRARY, [ADULT, CHILD, OTHER]), library(NESTED, [ADULT, OTHER])];
  const settings: Record<string, unknown> = {};
  const copies = new Map<string, AddonLocalCopy[]>([
    ["movie:tt1", [{ key: `${LIBRARY}/Heat.mkv`, libraryId: LIBRARY, size: 1, modified: "2026-01-01" }]],
    ["series:tt2:1:2", [{ key: `${LIBRARY}/Show.S01E02.mkv`, libraryId: LIBRARY, size: 999, modified: "2026-01-01" }]],
    ["movie:tt4", [
      { key: `${LIBRARY}/Heat.mkv`, libraryId: LIBRARY, size: 1, modified: "2026-01-01" },
      { key: `${LIBRARY}/Heat.1080p.mkv`, libraryId: LIBRARY, size: 999, modified: "2026-01-01" },
      { key: `${NESTED}/Secret.mkv`, libraryId: NESTED, size: 6, modified: "2026-01-01" },
    ]],
    ["movie:tt5", [{ key: `${LIBRARY}/Heat.mp4`, libraryId: LIBRARY, size: 4, modified: "2026-01-01" }]],
  ]);
  const titles: AddonLibraryTitle[] = [
    {
      key: `${LIBRARY}/Heat`, libraryId: LIBRARY, kind: "movie", name: "Heat", label: "Heat",
      year: "1995", description: "A crew plans a robbery.", catalogId: "tt1", added: "2026-01-03T00:00:00.000Z",
    },
    {
      key: `${LIBRARY}/Show`, libraryId: LIBRARY, kind: "series", name: "The Show", label: "Show",
      year: "2020", catalogId: "tt2", added: "2026-01-02T00:00:00.000Z",
    },
    {
      key: `${LIBRARY}/Jak nas vidi svet`, libraryId: LIBRARY, kind: "movie",
      name: "Jak nás vidí svět", label: "Jak nás vidí svět", year: "2024", added: "2026-01-04T00:00:00.000Z",
    },
    {
      key: `${LIBRARY}/Tom & Jerry`, libraryId: LIBRARY, kind: "movie",
      name: "Tom & Jerry", label: "Tom & Jerry", added: "2026-01-01T00:00:00.000Z",
    },
    {
      key: `${LIBRARY}/Mapped`, libraryId: LIBRARY, kind: "movie",
      name: "Mapped Film", label: "Mapped", catalogId: "tmdb:42", added: "2026-01-01T00:00:00.000Z",
    },
    {
      key: `${NESTED}/Secret`, libraryId: NESTED, kind: "movie", name: "Secret", label: "Secret",
      catalogId: "tt8", added: "2026-01-05T00:00:00.000Z",
    },
  ];
  const titleFiles = new Map<string, Array<AddonLocalCopy & { season?: number; episode?: number }>>([
    [`${LIBRARY}/Heat`, [{ key: `${LIBRARY}/Heat.mkv`, libraryId: LIBRARY, size: 1, modified: "2026-01-01T00:00:00.000Z" }]],
    [`${LIBRARY}/Show`, [
      { key: `${LIBRARY}/Show.S01E02.mkv`, libraryId: LIBRARY, size: 12, modified: "2026-01-02T00:00:00.000Z", season: 1, episode: 2 },
      { key: `${LIBRARY}/Show.S01E01.mkv`, libraryId: LIBRARY, size: 11, modified: "2026-01-01T00:00:00.000Z", season: 1, episode: 1 },
    ]],
    [`${LIBRARY}/Jak nas vidi svet`, [{
      key: `${LIBRARY}/Jak nas vidi svet/Jak.nas.vidi.svet.mkv`, libraryId: LIBRARY, size: 12,
      modified: "2026-01-04T00:00:00.000Z",
    }]],
    [`${NESTED}/Secret`, [{ key: `${NESTED}/Secret.mkv`, libraryId: NESTED, size: 6, modified: "2026-01-05T00:00:00.000Z" }]],
  ]);
  const artwork = new Map<string, string>([
    [`${LIBRARY}/Heat\0poster`, poster],
    [`${LIBRARY}/Heat\0background`, background],
    [`${NESTED}/Secret\0poster`, nestedPoster],
  ]);
  const imdbPairs = new Map<string, string>([["movie:42", "tt42"]]);
  const files = new Map([
    [`${LIBRARY}/Heat.mkv`, movie],
    [`${LIBRARY}/Heat.1080p.mkv`, alternate],
    [`${LIBRARY}/Heat.mp4`, mp4],
    [`${LIBRARY}/Show.S01E01.mkv`, episodeOne],
    [`${LIBRARY}/Show.S01E02.mkv`, episode],
    [`${LIBRARY}/Jak nas vidi svet/Jak.nas.vidi.svet.mkv`, alternate],
    [`${NESTED}/Secret.mkv`, secret],
  ]);
  const hidden = new Set<string>();
  /** Folders a nested library carves out for everybody but an administrator. */
  const adminOnly = new Set<string>();
  const viewers: Array<string | undefined> = [];
  const active = new Set<Active>();
  const destroyed: string[] = [];
  const stoppedSessions: string[] = [];
  const remoteCalls: Harness["remoteCalls"] = [];
  const mediaStreams: MediaStreamCall[] = [];
  const mediaGets: Harness["mediaGets"] = [];
  const grants: GrantCall[] = [];
  const validResources = new Set<string>();
  const resourceStreams = new Map<string, StreamItem>();
  const homeOrderCalls: express.Request[] = [];
  const homeRowCalls: Harness["homeRowCalls"] = [];
  const actAsInstallationCalls: Harness["actAsInstallationCalls"] = [];
  const addonOrder = new Map<string, string[]>();
  const addonOrders = new Map<string, AddonOrders>();
  const addonCatalogCalls: AddonCatalogCall[] = [];
  const titleMetaCalls: TitleMetaCall[] = [];
  const languageCalls: string[] = [];
  const imageFetches: string[] = [];
  const imageSources = new Map<string, { url: string; type: string; bytes: Buffer }>();
  const uiLanguages = new Map<string, string>();
  const imageIds = new Map<string, string>();
  let imageSequence = 0;
  const proxied = (value: string) => {
    const known = imageIds.get(value);
    if (known) return `/api/image/${known}`;
    const id = (++imageSequence).toString(36).padStart(32, "0");
    imageIds.set(value, id);
    imageSources.set(id, {
      url: value,
      type: /\.svg(?:$|\?)/i.test(value) ? "image/svg+xml" : "image/jpeg",
      bytes: Buffer.from(`image:${value}`),
    });
    return `/api/image/${id}`;
  };
  let resourceSequence = 0;
  let now = Date.now();
  const tickets = options.tickets ? options.tickets(() => now) : new AddonMediaTickets(() => now);
  const mediaConnections: MediaConnectionRecord[] = [];
  const remoteLibraries: RemoteLibraryRecord[] = [];
  const listedOwners: ResourceOwner[] = [];
  const mediaServerCalls: MediaServerCalls = {
    browse: [],
    detail: [],
    episodes: [],
    artwork: [],
    matched: [],
    list: [],
    assertCurrent: 0,
    readSubtitle: [],
  };
  const mediaServerArtwork = new Map<string, { type: string; bytes: Buffer }>();
  const playbackCounts: Array<{ id: string; userId: string }> = [];
  const progress: Harness["progress"] = [];
  const personalData: Harness["personalData"] = new Map();
  const addonUse = new AddonUseRegistry({ now: options.addonUseClock ?? Date.now });
  const state: FakeState = {
    users,
    addons: [],
    addonOrders: undefined,
    libraries,
    settings,
    mediaConnections,
    remoteLibraries,
  };
  const harness = {
    afterPersist: undefined as (() => Promise<void>) | undefined,
    requireAccessCalls: 0,
  };
  const store = {
    users: () => state.users,
    addons: () => state.addons,
    addonOrders: () => state.addonOrders,
    libraries: () => state.libraries,
    settings: () => state.settings,
    userData: (id: string) => ({ ...personalData.get(id), addonOrder: addonOrder.get(id), addonOrders: addonOrders.get(id) }),
    prefs: (id: string) => ({ uiLanguage: uiLanguages.get(id) ?? "en" }),
    mediaConnections: () => state.mediaConnections,
    remoteLibraries: () => state.remoteLibraries,
    update: async (mutator: (state: FakeState) => unknown) => {
      mutator(state);
      const hook = harness.afterPersist;
      harness.afterPersist = undefined;
      await hook?.();
    },
  } as unknown as Store;
  const actingInstallations = new WeakMap<express.Request, string>();
  const currentUser = (req: express.Request) => {
    const bearer = actingInstallations.get(req);
    if (bearer) return readAddonInstallation(store, bearer);
    return users.find((entry) => entry.id === req.get("x-user"));
  };
  const app = express();
  app.use(express.json());
  app.use("/api", roleMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const current = currentUser(req);
      return current ? { child: Boolean(current.child), catalogue: Boolean(current.catalogue) } : undefined;
    },
  }));
  app.use("/api", passwordChangeMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    mustChange: (req) => currentUser(req)?.mustChangePassword,
  }));
  app.use("/api", twoFactorSetupMiddleware({
    isOpen: () => false,
    isInternal: () => false,
    required: (req) => {
      const current = currentUser(req);
      return Boolean(current && settings.requireAdminTwoFactor && current.role === "admin" && !current.child && !current.twoFactor);
    },
  }));
  app.use("/api", restrictedMiddleware({ isOpen: () => false, isInternal: () => false }));
  const result: Harness = {
    base: "",
    verifiedAccounts: [],
    root,
    users,
    addons: state.addons,
    addonCatalogCalls,
    titleMetaCalls,
    languageCalls,
    imageFetches,
    imageSources,
    uiLanguages,
    addonOrder,
    addonOrders,
    setInstanceAddonOrders: (orders) => { state.addonOrders = orders; },
    libraries,
    mediaConnections,
    remoteLibraries,
    settings,
    copies,
    titles,
    titleFiles,
    artwork,
    imdbPairs,
    files,
    hidden,
    adminOnly,
    viewers,
    active,
    destroyed,
    stoppedSessions,
    get requireAccessCalls() { return harness.requireAccessCalls; },
    set afterPersist(hook) { harness.afterPersist = hook; },
    get afterPersist() { return harness.afterPersist; },
    tickets,
    remoteCalls,
    mediaStreams,
    mediaGets,
    grants,
    validResources,
    resourceStreams,
    homeOrderCalls,
    homeRowCalls,
    actAsInstallationCalls,
    mediaServerCalls,
    mediaServerArtwork,
    playbackCounts,
    progress,
    personalData,
    addonUse,
    close: async () => undefined,
  };
  const authorityForRequest = (req: express.Request): MediaServerAuthority => {
    const current = currentUser(req);
    if (!current) throw new ResourceError(401, "AUTH_REQUIRED");
    return {
      actor: { id: current.id, secret: current.secret },
      assertCurrent: () => {
        if (result.requireAccessFailure
          || (result.requireAccessFailureAfter !== undefined && harness.requireAccessCalls > result.requireAccessFailureAfter)) {
          throw result.requireAccessFailure ?? new ForbiddenError();
        }
      },
    };
  };
  const mediaServerTv: TvMediaServerDeps = {
    manager: {
      browseDirectory: async (authority, libraryId, query, signal) => {
        authority.assertCurrent();
        const record = query as Record<string, unknown>;
        mediaServerCalls.browse.push({ libraryId: String(libraryId), query: record });
        if (options.mediaServerBrowse) return options.mediaServerBrowse(authority, libraryId, query, signal);
        return { items: [], total: 0, asOf: "2026-01-01T00:00:00.000Z", stale: false, capabilities: READ_ONLY_MEDIA_CAPABILITIES };
      },
      itemDetail: async (authority, libraryId, itemId, signal) => {
        authority.assertCurrent();
        mediaServerCalls.detail.push({ libraryId: String(libraryId), itemId: String(itemId) });
        if (options.mediaServerDetail) return options.mediaServerDetail(authority, libraryId, itemId, signal);
        throw new ResourceError(404, "RESOURCE_NOT_FOUND");
      },
      itemEpisodes: async (authority, libraryId, itemId, query, signal, episodeOptions) => {
        authority.assertCurrent();
        const record = query as Record<string, unknown>;
        mediaServerCalls.episodes.push({ libraryId: String(libraryId), itemId: String(itemId), query: record });
        if (options.mediaServerEpisodes) return options.mediaServerEpisodes(authority, libraryId, itemId, query, signal, episodeOptions);
        return { items: [], total: 0, asOf: "2026-01-01T00:00:00.000Z", stale: false, capabilities: READ_ONLY_MEDIA_CAPABILITIES };
      },
      readArtwork: async (authority, libraryId, itemId, imageType, signal, artworkOptions) => {
        authority.assertCurrent();
        mediaServerCalls.artwork.push({
          libraryId: String(libraryId),
          itemId: String(itemId),
          imageType: String(imageType),
          options: artworkOptions as Record<string, unknown> | undefined,
        });
        if (options.mediaServerArtwork) {
          return options.mediaServerArtwork(authority, libraryId, itemId, imageType, signal, artworkOptions);
        }
        const found = mediaServerArtwork.get(`${libraryId}\0${itemId}\0${String(imageType)}`);
        return found
          ? new Response(Uint8Array.from(found.bytes), { status: 200, headers: { "content-type": found.type } })
          : new Response(null, { status: 404 });
      },
    },
    sources: {
      matched: async (authority, owner, libraryId, type, catalogId, signal, name) => {
        listedOwners.push(owner);
        // A real lookup takes time: the ticket is issued later than the owner was made.
        if (!options.immediateMatch) await new Promise((resolve) => setTimeout(resolve, 5));
        mediaServerCalls.matched.push({ libraryId, type, id: catalogId, name });
        if (options.mediaServerMatched) return options.mediaServerMatched(authority, owner, libraryId, type, catalogId, signal, name);
        return [];
      },
      list: async (authority, owner, libraryId, itemId, signal) => {
        listedOwners.push(owner);
        // A real lookup takes time: the ticket is issued later than the owner was made.
        await new Promise((resolve) => setTimeout(resolve, 5));
        mediaServerCalls.list.push({ libraryId, itemId });
        if (options.mediaServerList) return options.mediaServerList(authority, owner, libraryId, itemId, signal);
        return [];
      },
      assertCurrent: (stream, owner) => {
        mediaServerCalls.assertCurrent += 1;
        // As the real sealed reference does: the playing owner may not outlive the one the
        // source was sealed for, and must be the same installation.
        if (!listedOwners.some((listed) => listed.sid === owner.sid && owner.expiresAt <= listed.expiresAt)) {
          throw new Error("owner outlives the sealed source");
        }
        options.mediaServerAssertCurrent?.(stream, owner);
      },
      readSubtitle: async (stream, owner, signal) => {
        const subtitleIndex = openRemoteContent(stream.url)?.subtitleIndex;
        mediaServerCalls.readSubtitle.push({ stream, owner, subtitleIndex, signal });
        if (options.mediaServerReadSubtitle) return options.mediaServerReadSubtitle(stream, owner, signal);
        return { bytes: new Uint8Array(), contentType: "text/plain" };
      },
    },
  };
  registerTvAddonRoutes(app, {
    verifyAccount: async (userId, verify) => {
      try {
        await verify();
        result.verifiedAccounts.push({ userId, outcome: "ok" });
      } catch (error) {
        result.verifiedAccounts.push({ userId, outcome: messageKeyOf(error) ?? "error" });
        throw error;
      }
    },
    store,
    needsSetup: () => false,
    currentSession: () => undefined,
    currentUser,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async (sid) => {
      stoppedSessions.push(sid);
      for (const entry of active) if (entry.sid === sid) entry.res.destroy();
    },
    stopUserSessions: async () => undefined,
    requireAccess: (req) => {
      harness.requireAccessCalls += 1;
      if (result.requireAccessFailure
        || (result.requireAccessFailureAfter !== undefined && harness.requireAccessCalls > result.requireAccessFailureAfter)) {
        throw result.requireAccessFailure ?? new ForbiddenError();
      }
      options.requireAccess?.(req);
    },
    stopContentAccess: async () => undefined,
    libraryTarget: async (value, viewer) => {
      options.onResolveFile?.(value);
      viewers.push(viewer?.id);
      if (!viewer) throw new Error("the addon media path must resolve with a live viewer");
      const parsed = parseLibraryPath(value);
      const owner = parsed ? libraries.find((entry) => entry.id === parsed.libraryId) : undefined;
      if (!parsed || !owner || !libraryVisible(owner, viewer) || hidden.has(value)) throw new Error("hidden");
      const target = files.get(value);
      if (!target) throw new Error("missing");
      return target;
    },
    nestedHidden: (owner, relative, viewer) => Boolean(viewer && (hidden.has(`${owner.id}/${relative}`)
      || (viewer.role !== "admin" && adminOnly.has(`${owner.id}/${relative}`)))),
    localCopies: async (type, id) => copies.get(`${type}:${id}`) ?? [],
    localCopyFacts: options.localCopyFacts,
    libraryTitles: async () => {
      await options.titlesGate?.();
      return titles;
    },
    titleFiles: async (key) => {
      await options.filesGate?.();
      return titleFiles.get(key) ?? [];
    },
    titleArtwork: async (key, role) => options.titleArtwork
      ? options.titleArtwork(key, role)
      : artwork.get(`${key}\0${role}`),
    libraryKey: (value) => {
      const parsed = parseLibraryPath(value);
      if (parsed) return libraryPath(parsed.libraryId, parsed.relative);
      return libraries.length === 1 ? libraryPath(libraries[0]!.id, value) : value;
    },
    imdbOfTmdb: (kind, tmdb) => imdbPairs.get(`${kind}:${tmdb}`),
    remoteStreams: async (addons, type, id, signal, withinMs) => {
      remoteCalls.push({ addons: addons.map((entry) => entry.key), type, id });
      return options.remoteStreams ? options.remoteStreams(addons, type, id, signal, withinMs) : [];
    },
    authorityOf: authorityForRequest,
    mediaServerTv,
    ...(options.remoteLookupTimeoutMs === undefined ? {} : { remoteLookupTimeoutMs: options.remoteLookupTimeoutMs }),
    countPlayback: (id, account) => {
      playbackCounts.push({ id, userId: account.id });
    },
    addonUse,
    recordProgress: async (req, body, recordOptions) => {
      progress.push({ userId: currentUser(req)?.id, body, trackers: recordOptions?.trackers });
      options.onProgress?.(Number(body.position));
    },
    ...(options.playerClock ? { playerClock: options.playerClock } : {}),
    ...(options.playerEvents ? { playerEvents: options.playerEvents } : {}),
    addonCatalog: async (addon, type, id, extra, signal) => {
      addonCatalogCalls.push({ addon, type, id, extra, signal });
      return options.addonCatalog ? options.addonCatalog(addon, type, id, extra, signal) : [];
    },
    titleMeta: async (type, id, language, viewer, signal) => {
      titleMetaCalls.push({ type, id, language, viewer });
      return options.titleMeta ? options.titleMeta(type, id, language, viewer, signal) : null;
    },
    languageOf: (id) => {
      languageCalls.push(id);
      return uiLanguages.get(id) ?? "en";
    },
    actAsInstallation: (req, bearer) => {
      const user = readAddonInstallation(store, bearer);
      if (user) actingInstallations.set(req, bearer);
      actAsInstallationCalls.push({ req, bearer, ...(user ? { user } : {}) });
      return user;
    },
    home: {
      order: (req) => {
        homeOrderCalls.push(req);
        return typeof options.homeOrder === "function" ? options.homeOrder(req) : [...(options.homeOrder ?? (options.homeRow ? [{ id: "favorites", kind: "builtin" } as HomeOrderEntry] : []))];
      },
      row: async (req, _res, id, rowOptions) => {
        homeRowCalls.push({ req, id, options: rowOptions });
        return options.homeRow ? options.homeRow(req, id, rowOptions) : undefined;
      },
    } satisfies Pick<HomeBuilder, "order" | "row">,
    images: {
      rewriteMeta: <T extends MetaItem>(item: T, _detail = false, always = false): T => {
        if (!always && result.secureOff) return item;
        const next = { ...item } as Record<string, unknown>;
        for (const key of ["poster", "background", "logo"]) {
          if (typeof next[key] === "string") next[key] = proxied(next[key] as string);
        }
        if (Array.isArray(next.videos)) {
          next.videos = next.videos.map((video) => {
            const copy = { ...video };
            if (typeof copy.thumbnail === "string") copy.thumbnail = proxied(copy.thumbnail);
            return copy;
          });
        }
        return next as T;
      },
      fetch: async (id, signal) => {
        imageFetches.push(id);
        await options.onImageFetch?.(id, signal);
        if (signal?.aborted) return undefined;
        const source = imageSources.get(id);
        return source ? { file: source.url, type: source.type, etag: `"${id}"` } : undefined;
      },
      readCached: async (id, signal) => signal?.aborted ? undefined : imageSources.get(id)?.bytes,
      source: (id) => imageSources.get(id)?.url,
    },
    mediaResources: {
      mediaStream: (stream, owner) => {
        mediaStreams.push({ stream, owner });
        const resourceId = `media_${++resourceSequence}`;
        validResources.add(resourceId);
        resourceStreams.set(resourceId, stream);
        return { stream, resourceId };
      },
      get: (resourceId, sid, scope) => {
        mediaGets.push({ resourceId, sid, scope });
        if (!validResources.has(resourceId)) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
        return { id: resourceId, stream: resourceStreams.get(resourceId)! } as never;
      },
    },
    airplayAccess: {
      create: (playbackId, owner, resourceId, live) => {
        grants.push({ playbackId, owner, resourceId, live });
      },
      keep: (playbackId, owner, resourceId, live) => {
        if (grants.some((grant) => grant.playbackId === playbackId && grant.resourceId === resourceId)) return;
        grants.push({ playbackId, owner, resourceId, live });
      },
      url: (playbackId, url) => `${url}${url.includes("?") ? "&" : "?"}airplay=token-${playbackId}`,
    },
    trackMedia: (owner: ResourceOwner, res: express.Response) => {
      const entry: Active = { sid: owner.sid, destroyed: false, res };
      const original = res.destroy.bind(res);
      entry.res = { destroy() { entry.destroyed = true; destroyed.push(entry.sid); original(); options.onDestroyed?.(entry.sid); } };
      if (options.stallMedia) {
        let stalled = false;
        res.write = ((...args: unknown[]) => {
          if (!stalled) {
            stalled = true;
            res.flushHeaders();
            return false;
          }
          return (express.response.write as (...values: unknown[]) => boolean).apply(res, args);
        }) as typeof res.write;
      }
      active.add(entry);
      res.once("close", () => active.delete(entry));
    },
    tickets,
    ...(options.transferCheckMs ? { transferCheckMs: options.transferCheckMs } : {}),
    ...(options.lookups ? { lookups: options.lookups } : {}),
    ...(options.sourceLookups ? { sourceLookups: options.sourceLookups } : {}),
    ...(options.remoteArtLookups ? { remoteArtLookups: options.remoteArtLookups } : {}),
    ...(options.remoteEpisodesDeadlineMs === undefined ? {} : { remoteEpisodesDeadlineMs: options.remoteEpisodesDeadlineMs }),
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ error: error instanceof Error ? error.message : String(error), messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  result.base = `http://127.0.0.1:${port}`;
  result.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  };
  return result;
};

const manager = (
  harness: Harness,
  userId: string,
  childId?: string,
  init: {
    method?: string;
    fetchSite?: string;
    origin?: string;
    contentType?: string | null;
    intent?: boolean;
    body?: unknown;
  } = {},
) => {
  const method = init.method ?? "GET";
  const mutation = method !== "GET";
  const contentType = init.contentType === undefined ? (mutation ? "application/json" : null) : init.contentType;
  return fetch(`${harness.base}/api/tv-addon/installation${childId ? `?childId=${childId}` : ""}`, {
    method,
    headers: {
      "x-user": userId,
      ...(init.fetchSite ? { "sec-fetch-site": init.fetchSite } : {}),
      ...(init.origin ? { origin: init.origin } : {}),
      ...(init.intent ? { "x-tv-addon-intent": "manage" } : {}),
      ...(contentType ? { "content-type": contentType } : {}),
    },
    body: mutation && init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
};

const issue = async (harness: Harness, userId: string, childId?: string) => {
  const response = await manager(harness, userId, childId, { method: "POST", body: {} });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { active: boolean; manifestUrl: string };
  assert.equal(body.active, true);
  return body.manifestUrl;
};

const bearerOf = (manifestUrl: string) => {
  const parts = new URL(manifestUrl).pathname.split("/").filter(Boolean);
  return parts[parts.indexOf("tv-addon") + 1]!;
};
const addonCatalogueId = (addonKey: string, catalogueId: string) =>
  `ad.${Buffer.from(addonKey).toString("base64url")}.${Buffer.from(catalogueId).toString("base64url")}`;
const artSignatureFor = (user: UserRecord, imageId: string, source = "sosac") =>
  createHmac("sha256", user.secret)
    .update(`${addonInstallationSid(user)}\0art\0${source}\0${imageId}`)
    .digest("base64url")
    .slice(0, 32);
const remoteArtSignatureFor = (user: UserRecord, libraryId: string, itemId: string, role: "poster" | "background") =>
  createHmac("sha256", user.secret)
    .update(`${addonInstallationSid(user)}\0rart\0${libraryId}\0${itemId}\0${role}`)
    .digest("base64url")
    .slice(0, 32);
const remoteArtUrlFor = (harness: Harness, user: UserRecord, libraryId: string, itemId: string, role: "poster" | "background") =>
  `${harness.base}/tv-addon/rart/${user.id}/${Buffer.from(libraryId).toString("base64url")}/${encodeURIComponent(itemId)}/${role}/${remoteArtSignatureFor(user, libraryId, itemId, role)}?c=2`;
const remoteItemIdFor = (libraryId: string, itemId: string) =>
  `soffr:${Buffer.from(libraryId).toString("base64url")}.${itemId}`;
const homeCatalogId = (rowId: HomeRowId) => `home.${Buffer.from(rowId).toString("base64url")}`;
const soffIdFor = (key: string) => `soff:${createHash("sha256").update(`stremio-offline/tv-title\0${key}`).digest("base64url").slice(0, 22)}`;
const streamsOf = async (harness: Harness, manifestUrl: string, type: string, id: string) => {
  const bearer = bearerOf(manifestUrl);
  const response = await fetch(`${harness.base}/tv-addon/${bearer}/stream/${type}/${id}.json`);
  assert.equal(response.status, 200);
  return response.json() as Promise<{ streams: Array<{
    name: string;
    title: string;
    description?: string;
    url: string;
    behaviorHints?: { filename?: string; videoSize?: number; notWebReady?: boolean; bingeGroup?: string; videoHash?: string };
    subtitles?: Array<{ id: string; url: string; lang: string }>;
  }> }>;
};
const clearCompetingHeatVideos = async (harness: Harness) => {
  await Promise.all([
    rm(path.join(harness.root, "Heat.1080p.mkv")),
    rm(path.join(harness.root, "Heat.mp4")),
  ]);
};
const writeHeatSidecar = async (harness: Harness, name: string, data: string | Uint8Array) => {
  const target = path.join(harness.root, name);
  await writeFile(target, data);
  harness.files.set(`${LIBRARY}/${name}`, target);
};
interface CatalogMeta {
  id: string;
  type: string;
  name: string;
  poster: string;
  posterShape: string;
  releaseInfo?: string;
  description?: string;
}
const catalogOf = async (
  harness: Harness,
  manifestUrl: string,
  type: "movie" | "series",
  catalogId: string,
  extra = "",
) => {
  const bearer = bearerOf(manifestUrl);
  const suffix = extra ? `/${extra}` : "";
  const response = await fetch(`${harness.base}/tv-addon/${bearer}/catalog/${type}/${catalogId}${suffix}.json`);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<{ metas: CatalogMeta[] }>;
};
const metaOf = async (harness: Harness, manifestUrl: string, type: "movie" | "series", id: string) => {
  const bearer = bearerOf(manifestUrl);
  const response = await fetch(`${harness.base}/tv-addon/${bearer}/meta/${type}/${id}.json`);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<{
    meta: null | {
      id: string;
      type: string;
      name: string;
      poster: string;
      background: string;
      description?: string;
      releaseInfo?: string;
      videos?: Array<{ id: string; title: string; season: number; episode: number; released: string }>;
    };
  }>;
};

test("management is adult-self only, with an administrator's explicit child target", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const initial = await manager(harness, ADULT);
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { active: false });
  const manifestUrl = await issue(harness, ADULT);
  assert.match(manifestUrl, /^http:\/\/127\.0\.0\.1:\d+\/tv-addon\/usr_00000002\.[A-Za-z0-9_-]{43}\/manifest\.json$/);
  assert.deepEqual(await (await manager(harness, ADULT)).json(), { active: true }, "GET never returns the clear URL");

  assert.equal((await manager(harness, OTHER, CHILD, { method: "POST", body: {} })).status, 403, "another adult cannot target a child");
  assert.equal((await manager(harness, ADMIN, OTHER, { method: "POST", body: {} })).status, 403, "an adult target other than a child is refused");
  assert.equal((await manager(harness, CHILD, undefined, { method: "POST", body: {} })).status, 403, "a child cannot provision");
  assert.match(await issue(harness, ADMIN, CHILD), new RegExp(`^http://127\\.0\\.0\\.1:\\d+/tv-addon/${CHILD}\\.`));

  harness.users.find((entry) => entry.id === ADULT)!.disabled = true;
  assert.equal((await manager(harness, ADULT, undefined, { method: "POST", body: {} })).status, 403);
});

const reveal = (harness: Harness, userId: string, body: unknown, childId?: string, contentType = "application/json") =>
  fetch(`${harness.base}/api/tv-addon/installation/reveal${childId ? `?childId=${childId}` : ""}`, {
    method: "POST",
    headers: { "x-user": userId, "content-type": contentType },
    body: JSON.stringify(body),
  });
const revealed = async (harness: Harness, userId: string, body: unknown, childId?: string) => {
  const response = await reveal(harness, userId, body, childId);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json() as { active: boolean; manifestUrl: string }).manifestUrl;
};
const PASSWORD = "correct horse battery";
const withPasswords = async (harness: Harness) => {
  const passwordHash = await hashPassword(PASSWORD);
  for (const entry of harness.users) entry.passwordHash = passwordHash;
};

test("the live link is shown again after the password, unchanged and still working", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await withPasswords(harness);

  const refused = await reveal(harness, ADULT, { currentPassword: PASSWORD });
  assert.equal(refused.status, 409, "no link yet, nothing to show");
  assert.equal(((await refused.json()) as { messageKey: string }).messageKey, "err.tvAddonNotRevealable");

  const manifestUrl = await issue(harness, ADULT);
  const digest = harness.users.find((entry) => entry.id === ADULT)!.addonInstallationDigest;
  const wrong = await reveal(harness, ADULT, { currentPassword: "nope" });
  assert.equal(wrong.status, 400);
  assert.equal(((await wrong.json()) as { messageKey: string }).messageKey, "err.wrongCurrentPassword");
  assert.equal((await reveal(harness, ADULT, {})).status, 400, "no password, no link");
  assert.equal((await reveal(harness, ADULT, { currentPassword: PASSWORD }, undefined, "text/plain")).status, 415);

  assert.equal(await revealed(harness, ADULT, { currentPassword: PASSWORD }), manifestUrl);
  assert.equal(await revealed(harness, ADULT, { currentPassword: PASSWORD }), manifestUrl);
  assert.equal(harness.users.find((entry) => entry.id === ADULT)!.addonInstallationDigest, digest, "showing never rotates");
  assert.equal((await fetch(manifestUrl)).status, 200, "the TV's copy keeps working");
  assert.deepEqual(harness.verifiedAccounts, [
    { userId: ADULT, outcome: "ok" },
    { userId: ADULT, outcome: "err.wrongCurrentPassword" },
    { userId: ADULT, outcome: "err.wrongCurrentPassword" },
    { userId: ADULT, outcome: "ok" },
    { userId: ADULT, outcome: "ok" },
  ], "a wrong password fails inside the account's failure record");

  const rotated = await issue(harness, ADULT);
  assert.equal(await revealed(harness, ADULT, { currentPassword: PASSWORD }), rotated);
  assert.equal((await fetch(manifestUrl)).status, 404, "the old link stays dead");

  assert.equal((await manager(harness, ADULT, undefined, { method: "DELETE", body: {} })).status, 200);
  assert.equal((await reveal(harness, ADULT, { currentPassword: PASSWORD })).status, 409, "a removed link is not shown");
});

test("an administrator shows a child's link with their own password; nobody else can", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await withPasswords(harness);
  const childUrl = await issue(harness, ADMIN, CHILD);
  harness.users.find((entry) => entry.id === CHILD)!.passwordHash = await hashPassword("child password");

  assert.equal((await reveal(harness, ADMIN, { currentPassword: "child password" }, CHILD)).status, 400, "the child's password is not the administrator's");
  assert.equal(await revealed(harness, ADMIN, { currentPassword: PASSWORD }, CHILD), childUrl);
  assert.equal((await reveal(harness, OTHER, { currentPassword: PASSWORD }, CHILD)).status, 403, "another adult cannot");
  assert.equal((await reveal(harness, CHILD, { currentPassword: "child password" })).status, 403, "a child cannot");

  const adultUrl = await issue(harness, ADULT);
  assert.equal((await reveal(harness, ADMIN, { currentPassword: PASSWORD }, ADULT)).status, 403, "an administrator cannot show an adult's link");
  assert.equal(await revealed(harness, ADULT, { currentPassword: PASSWORD }), adultUrl);
});

test("with two-factor sign-in on, showing the link takes a fresh code", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await withPasswords(harness);
  const manifestUrl = await issue(harness, ADULT);
  const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
  harness.users.find((entry) => entry.id === ADULT)!.twoFactor = {
    enabledAt: "2026-01-01T00:00:00.000Z",
    apps: [{ id: "app_1", name: "", secret, addedAt: "2026-01-01T00:00:00.000Z", lastStep: -1 }],
    recovery: [],
  };
  const required = await reveal(harness, ADULT, { currentPassword: PASSWORD });
  assert.equal(required.status, 400);
  assert.equal(((await required.json()) as { messageKey: string }).messageKey, "err.codeRequired");
  const step = Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS);
  const code = totpAt(secret, step);
  const accepted = [step - 1, step, step + 1].map((near) => totpAt(secret, near));
  const wrongCode = ["000000", "111111", "222222", "333333"].find((candidate) => !accepted.includes(candidate))!;
  assert.equal((await reveal(harness, ADULT, { currentPassword: PASSWORD, code: wrongCode })).status, 400);
  assert.equal(await revealed(harness, ADULT, { currentPassword: PASSWORD, code }), manifestUrl);
  const reused = await reveal(harness, ADULT, { currentPassword: PASSWORD, code });
  assert.equal(reused.status, 400, "a spent code does not open it twice");
  assert.deepEqual(harness.verifiedAccounts.map((entry) => entry.outcome),
    ["err.codeRequired", "err.badCode", "ok", "err.badCode"], "a wrong code fails inside the failure record");
});

test("a recovery code is not spent when there is no link to show", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await withPasswords(harness);
  await issue(harness, ADULT);
  const account = harness.users.find((entry) => entry.id === ADULT)!;
  delete account.addonInstallationSealed;
  const recoveryCode = "ABCD-EFGH-JKLM";
  account.twoFactor = {
    enabledAt: "2026-01-01T00:00:00.000Z",
    apps: [{ id: "app_1", name: "", secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", addedAt: "2026-01-01T00:00:00.000Z", lastStep: -1 }],
    recovery: [hashRecoveryCode(recoveryCode)],
  };
  const refused = await reveal(harness, ADULT, { currentPassword: PASSWORD, recoveryCode });
  assert.equal(refused.status, 409);
  assert.equal(account.twoFactor.recovery.length, 1, "the recovery code is still there");
});

test("a link issued before links were sealed becomes showable once the TV loads it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await withPasswords(harness);
  const manifestUrl = await issue(harness, ADULT);
  const account = harness.users.find((entry) => entry.id === ADULT)!;
  delete account.addonInstallationSealed;
  const digest = account.addonInstallationDigest;
  assert.equal((await reveal(harness, ADULT, { currentPassword: PASSWORD })).status, 409);

  const forged = manifestUrl.replace(/(usr_00000002\.)[A-Za-z0-9_-]{43}/, `$1${"A".repeat(43)}`);
  assert.equal((await fetch(forged)).status, 404);
  assert.equal(account.addonInstallationSealed, undefined, "a wrong link seals nothing");

  assert.equal((await fetch(manifestUrl)).status, 200);
  for (let i = 0; i < 50 && account.addonInstallationSealed === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await revealed(harness, ADULT, { currentPassword: PASSWORD }), manifestUrl);
  assert.equal(account.addonInstallationDigest, digest, "the link itself did not change");
});

test("the manifest carries the app's version and a PNG logo on the address the TV used", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const manifest = await (await fetch(manifestUrl)).json() as { version: string; logo?: string };
  assert.equal(manifest.version, build.version);
  assert.notEqual(manifest.version, "1.0.0");
  assert.equal(manifest.logo, `${harness.base}/icon-512.png`);
});

test("mutations require same-origin browser intent and JSON or an explicit intent header", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const origin = harness.base;

  assert.equal((await manager(harness, ADULT, undefined, { method: "POST", origin: "https://evil.example", body: {} })).status, 403);
  assert.equal((await manager(harness, ADULT, undefined, { method: "POST", fetchSite: "same-site", body: {} })).status, 403);
  assert.equal((await manager(harness, ADULT, undefined, { method: "POST", contentType: "text/plain", body: {} })).status, 415);
  assert.equal(harness.users.find((entry) => entry.id === ADULT)!.addonInstallationDigest, undefined);
  assert.equal((await manager(harness, ADULT, undefined, { method: "POST", origin, body: {} })).status, 200);
  assert.equal((await manager(harness, ADULT, undefined, { method: "DELETE", contentType: null, body: {} })).status, 415);
  assert.equal((await manager(harness, ADULT, undefined, { method: "DELETE", contentType: "text/plain", intent: true, body: {} })).status, 200);

  const previous = process.env.RESTRICTED_MODE;
  process.env.RESTRICTED_MODE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.RESTRICTED_MODE;
    else process.env.RESTRICTED_MODE = previous;
  });
  assert.equal((await manager(harness, ADULT)).status, 200);
  assert.equal((await manager(harness, ADULT, undefined, { method: "POST", body: {} })).status, 403);
});

test("behind a TLS-terminating proxy an ordinary account manages its link from the HTTPS page", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  // The server sees plain HTTP from the proxy; the browser page is HTTPS on the same host.
  const secure = harness.base.replace(/^http:/, "https:");
  const issued = await manager(harness, ADULT, undefined, { method: "POST", fetchSite: "same-origin", origin: secure, body: {} });
  assert.equal(issued.status, 200, await issued.clone().text());
  const { manifestUrl } = await issued.json() as { manifestUrl: string };
  assert.ok(manifestUrl.startsWith(`${secure}/tv-addon/`), manifestUrl);
  assert.equal((await manager(harness, ADULT, undefined, { method: "DELETE", fetchSite: "same-origin", origin: secure, body: {} })).status, 200);

  const otherHost = new URL(secure);
  otherHost.hostname = "evil.example";
  assert.equal((await manager(harness, ADULT, undefined, { method: "POST", origin: otherHost.origin, body: {} })).status, 403);
  const downgrade = {
    protocol: "https",
    socket: { encrypted: true },
    get: (name: string) => name === "host" ? "media.example.test" : name === "origin" ? "http://media.example.test" : undefined,
  } as unknown as express.Request;
  assert.equal(addonBaseUrl(downgrade, ""), "https://media.example.test");
});

test("behind a TLS-terminating proxy the TV gets HTTPS addresses for artwork and streams", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const secure = harness.base.replace(/^http:/, "https:");
  // The TV reached the proxy over HTTPS; the server sees plain HTTP plus the proxy's header.
  const viaProxy = { "x-forwarded-proto": "https" };
  const manifest = await (await fetch(manifestUrl, { headers: viaProxy })).json() as { logo: string };
  assert.equal(manifest.logo, `${secure}/icon-512.png`);
  const bearer = bearerOf(manifestUrl);
  const streams = await (await fetch(`${harness.base}/tv-addon/${bearer}/stream/movie/tt1.json`, { headers: viaProxy })).json() as {
    streams: Array<{ url: string }>;
  };
  const ticket = streams.streams[0]!.url;
  assert.ok(ticket.startsWith(`${secure}/tv-addon/media/`), ticket);
});

test("every request the addon link makes counts as the account's use: manifest, streams and the film itself", async (t) => {
  let now = Date.parse("2026-12-20T12:00:00.000Z");
  const harness = await mount({ addonUseClock: () => now });
  t.after(harness.close);
  const account = () => harness.users.find((entry) => entry.id === ADULT)!;
  const manifestUrl = await issue(harness, ADULT);
  const bearer = bearerOf(manifestUrl);
  assert.equal(harness.addonUse.lastSeen(account()), undefined, "issuing the link is not using it");

  assert.equal((await fetch(manifestUrl)).status, 200);
  assert.equal(harness.addonUse.lastSeen(account()), now);
  now += 60_000;
  const streams = await (await fetch(`${harness.base}/tv-addon/${bearer}/stream/movie/tt1.json`)).json() as {
    streams: Array<{ url: string }>;
  };
  assert.equal(harness.addonUse.lastSeen(account()), now);
  now += 60_000;
  const ticket = streams.streams[0]!.url;
  await (await fetch(ticket, { headers: { range: "bytes=0-0" } })).arrayBuffer();
  assert.equal(harness.addonUse.lastSeen(account()), now, "the film read through a ticket");

  const used = now;
  now += 60_000;
  assert.equal((await fetch(`${harness.base}/tv-addon/${bearer}/unknown/path.json`)).status, 404);
  const forged = `${bearer.slice(0, -1)}${bearer.endsWith("A") ? "B" : "A"}`;
  assert.equal((await fetch(`${harness.base}/tv-addon/${forged}/manifest.json`)).status, 404);
  assert.equal(harness.addonUse.lastSeen(account()), used, "an unknown path or a forged link is nobody's use");
});

test("a ticket that outlived its link's secret neither counts as use nor brings a dead link back to the list", async (t) => {
  let now = Date.parse("2026-12-20T12:00:00.000Z");
  const harness = await mount({ addonUseClock: () => now });
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const streams = await (await fetch(`${harness.base}/tv-addon/${bearerOf(manifestUrl)}/stream/movie/tt1.json`)).json() as {
    streams: Array<{ url: string }>;
  };
  const account = harness.users.find((entry) => entry.id === ADULT)!;
  assert.equal(harness.addonUse.lastSeen(account), now);
  // A password reset by an administrator gives the account a new secret: the link and its
  // tickets stop answering, but a TV may still retry a ticket for a while.
  account.secret = "secret-after-reset";
  now += 60_000;
  await (await fetch(streams.streams[0]!.url, { headers: { range: "bytes=0-0" } })).arrayBuffer();
  assert.equal(harness.addonUse.view(account), undefined, "the dead link is not listed");
  assert.equal(harness.addonUse.lastSeen(account), undefined, "nor counted as the account's activity");
});

test("PUBLIC_URL wins with its base path, while no configured value uses only the request host", () => {
  const request = {
    protocol: "http",
    socket: { encrypted: false },
    get: (name: string) => name === "host" ? "192.168.1.20:8090" : undefined,
  } as unknown as express.Request;
  assert.equal(addonBaseUrl(request, "https://media.example.test/stremio/"), "https://media.example.test/stremio");
  assert.equal(addonBaseUrl(request, "javascript:alert(1)"), "http://192.168.1.20:8090");
  assert.equal(addonBaseUrl({ ...request, get: (name: string) => name === "host" ? "evil.example/path" : undefined } as express.Request, ""), undefined);
  const forwarded = (proto: string, protocol = "http") => ({
    ...request,
    protocol,
    get: (name: string) => name === "host" ? "media.example.test" : name === "x-forwarded-proto" ? proto : undefined,
  } as unknown as express.Request);
  assert.equal(addonBaseUrl(forwarded("https"), ""), "https://media.example.test");
  assert.equal(addonBaseUrl(forwarded("HTTPS, http"), ""), "https://media.example.test");
  assert.equal(addonBaseUrl(forwarded("http", "https"), ""), "https://media.example.test", "never lowered");
  assert.equal(addonBaseUrl(forwarded("ftp"), ""), "http://media.example.test");
});

test("a live administrator two-factor requirement blocks management and issued media", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADMIN);
  const stream = await streamsOf(harness, manifestUrl, "movie", "tt1");
  harness.settings.requireAdminTwoFactor = true;
  assert.equal((await manager(harness, ADMIN, undefined, { method: "POST", body: {} })).status, 403);
  assert.equal((await fetch(stream.streams[0]!.url)).status, 404);
});

test("a queued mutation rechecks the browser session and cannot return a stale URL", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.requireAccessFailure = new ForbiddenError();
  assert.equal((await manager(harness, ADULT, undefined, { method: "POST", body: {} })).status, 403);
  assert.equal(harness.users.find((entry) => entry.id === ADULT)!.addonInstallationDigest, undefined);
  assert.ok(harness.requireAccessCalls > 0);

  harness.requireAccessFailure = undefined;
  const persisted = deferred();
  const release = deferred();
  harness.afterPersist = async () => {
    persisted.resolve();
    await release.promise;
  };
  const pending = manager(harness, ADULT, undefined, { method: "POST", body: {} });
  await persisted.promise;
  harness.users.find((entry) => entry.id === ADULT)!.disabled = true;
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 403);
  assert.equal((await response.text()).includes("manifestUrl"), false);
});

test("a session revoked after persistence cannot receive the newly issued URL", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.requireAccessFailureAfter = 1;
  const response = await manager(harness, ADULT, undefined, { method: "POST", body: {} });
  assert.equal(response.status, 403);
  assert.equal((await response.text()).includes("manifestUrl"), false);
  assert.ok(harness.requireAccessCalls >= 2);
});

test("manifest, streams and media preflight are cookie-free and media URLs contain no bearer", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const manifest = await fetch(manifestUrl, { headers: { cookie: "should=not-be-read" } });
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get("access-control-allow-origin"), "*");
  assert.equal(manifest.headers.get("access-control-allow-credentials"), null);
  assert.match(manifest.headers.get("cache-control") ?? "", /private/);
  assert.match(manifest.headers.get("cache-control") ?? "", /no-store/);
  const addon = await manifest.json() as { catalogs: Array<{ id: string }>; resources: unknown[]; types: string[] };
  assert.deepEqual(addon.catalogs.map((catalog) => catalog.id), [
    `lib.${LIBRARY}.movie`,
    `lib.${LIBRARY}.series`,
    `lib.${NESTED}.movie`,
    `lib.${NESTED}.series`,
    `find.lib.${LIBRARY}.movie`,
    `find.lib.${LIBRARY}.series`,
    `find.lib.${NESTED}.movie`,
    `find.lib.${NESTED}.series`,
  ]);
  assert.deepEqual(addon.resources, [
    "catalog",
    { name: "meta", types: ["movie", "series"], idPrefixes: ["soff:", "soffr:"] },
    { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "soff:", "soffr:"] },
    { name: "player", types: ["movie", "series"], idPrefixes: ["tt", "soff:"] },
  ]);
  const manifestHead = await fetch(manifestUrl, { method: "HEAD" });
  assert.equal(manifestHead.status, 200);
  assert.equal(await manifestHead.text(), "");

  const bearer = bearerOf(manifestUrl);
  const streamPath = `${harness.base}/tv-addon/${bearer}/stream/movie/tt1.json`;
  const streamHead = await fetch(streamPath, { method: "HEAD" });
  assert.equal(streamHead.status, 200);
  assert.equal(await streamHead.text(), "");
  const stream = await streamsOf(harness, manifestUrl, "movie", "tt1");
  const ticketUrl = stream.streams[0]!.url;
  assert.match(ticketUrl, new RegExp(`^${harness.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/tv-addon/media/[A-Za-z0-9_-]{43}$`));
  assert.equal(ticketUrl.includes(bearer), false, "the installation credential never reaches a player");
  assert.equal(JSON.stringify(stream).includes("file://"), false);
  assert.equal(JSON.stringify(stream).includes("Heat.mkv"), true, "an accessible filename is allowed");
  assert.equal(JSON.stringify(stream).includes(LIBRARY), false, "the library key does not escape");

  for (const pathname of [manifestUrl, streamPath, ticketUrl]) {
    const options = await fetch(pathname, {
      method: "OPTIONS",
      headers: {
        origin: "https://tv.example.test",
        "access-control-request-method": "GET",
        "access-control-request-headers": "Range",
      },
    });
    assert.equal(options.status, 204);
    assert.match(options.headers.get("access-control-allow-methods") ?? "", /OPTIONS/);
    assert.match(options.headers.get("access-control-allow-headers") ?? "", /Range/);
  }
});

test("the manifest lists each visible library in library order and only its catalogue types", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const ungranted = { ...library("lib_00000003", [OTHER]), type: "movie" as const };
  harness.libraries.push(ungranted);

  const adult = await fetch(await issue(harness, ADULT));
  const adultManifest = await adult.json() as {
    catalogs: Array<{ id: string; type: string; name: string; extra: Array<{ name: string }> }>;
    behaviorHints: { configurable: boolean };
    idPrefixes: string[];
  };
  assert.deepEqual(adultManifest.catalogs.map((catalog) => catalog.id), [
    `lib.${LIBRARY}.movie`,
    `lib.${LIBRARY}.series`,
    `lib.${NESTED}.movie`,
    `lib.${NESTED}.series`,
    `find.lib.${LIBRARY}.movie`,
    `find.lib.${LIBRARY}.series`,
    `find.lib.${NESTED}.movie`,
    `find.lib.${NESTED}.series`,
  ]);
  assert.equal(adultManifest.catalogs.some((catalog) => catalog.id.startsWith(`lib.${ungranted.id}.`)), false);
  assert.deepEqual(adultManifest.catalogs[0]!.extra, [
    { name: "genre", isRequired: true, options: ["All"] },
    { name: "skip" },
  ]);
  assert.deepEqual(adultManifest.idPrefixes, ["tt", "soff:", "soffr:"]);
  assert.deepEqual(adultManifest.behaviorHints, { configurable: false });

  const child = await fetch(await issue(harness, ADMIN, CHILD));
  const childManifest = await child.json() as { catalogs: Array<{ id: string }> };
  assert.deepEqual(childManifest.catalogs.map((catalog) => catalog.id), [
    `lib.${LIBRARY}.movie`,
    `lib.${LIBRARY}.series`,
    `find.lib.${LIBRARY}.movie`,
    `find.lib.${LIBRARY}.series`,
  ]);
});

test("remote manifest rows use only live grants, connections and library types", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.mediaConnections.push(
    mediaConnection(CONNECTION),
    mediaConnection(CONNECTION_TWO, { enabled: false }),
  );
  harness.remoteLibraries.push(
    remoteLibrary(REMOTE, CONNECTION, { type: "mixed", order: 2 }),
    remoteLibrary(REMOTE_TWO, CONNECTION, { type: "series", order: 1, enabled: false }),
    remoteLibrary("rlib_00000000000000000000000000000003", CONNECTION, { order: 0, allowedUsers: [OTHER] }),
    remoteLibrary("rlib_00000000000000000000000000000004", CONNECTION_TWO, { order: -1 }),
  );
  const manifest = await (await fetch(await issue(harness, ADULT))).json() as {
    catalogs: Array<{ id: string; name: string; extra: unknown[] }>;
  };
  assert.deepEqual(
    manifest.catalogs.filter((catalog) => catalog.id.startsWith("rem.")).map((catalog) => catalog.id),
    [`rem.${REMOTE}.movie`, `rem.${REMOTE}.series`],
  );
  assert.deepEqual(
    manifest.catalogs.filter((catalog) => catalog.id.startsWith(`find.rem.${REMOTE}.`)).map((catalog) => catalog.id),
    [`find.rem.${REMOTE}.movie`, `find.rem.${REMOTE}.series`],
  );
  const row = manifest.catalogs.find((catalog) => catalog.id === `rem.${REMOTE}.movie`)!;
  assert.equal(row.name, "Remote 1");
  assert.deepEqual(row.extra, [
    { name: "genre", isRequired: true, options: ["All"] },
    { name: "skip" },
  ]);
  assert.deepEqual(harness.mediaServerCalls, {
    browse: [], detail: [], episodes: [], artwork: [], matched: [], list: [], assertCurrent: 0, readSubtitle: [],
  });
});

test("remote page cursors are bounded, expire and evict the oldest skip", () => {
  let now = 1_000;
  const cursors = new RemotePageCursors(() => now, 2, 100);
  cursors.remember("a", "a1");
  cursors.remember("b", "b1");
  assert.equal(cursors.get("a"), "a1");
  cursors.remember("c", "c1");
  assert.equal(cursors.get("b"), undefined, "the least recently used entry is evicted");
  assert.equal(cursors.get("a"), "a1");
  now += 101;
  assert.equal(cursors.get("a"), undefined, "a cursor older than its window is gone");
});

test("a remote catalogue page maps safe ids, remembers its cursor and searches in one call", async (t) => {
  const harness = await mount({
    mediaServerBrowse: async (_authority, _libraryId, query) => {
      const values = query as Record<string, unknown>;
      if (values.search === "matrix") {
        return {
          items: [publicRemoteItem({ id: "search-1", name: "Search result", type: "movie", providerIds: { imdb: "tt404" } })],
          total: 1,
          asOf: "2026-01-01T00:00:00.000Z",
          stale: false,
          capabilities: READ_ONLY_MEDIA_CAPABILITIES,
        };
      }
      if (values.cursor === "next-page") {
        return {
          items: [publicRemoteItem({ id: "item.2", name: "Second page", type: "movie" })],
          total: 3,
          asOf: "2026-01-01T00:00:00.000Z",
          stale: false,
          capabilities: READ_ONLY_MEDIA_CAPABILITIES,
        };
      }
      return {
        items: [
          publicRemoteItem({
            id: "item.1",
            name: "Merged film",
            type: "movie",
            year: 2024,
            overview: "A safe description",
            poster: "http://media.example/private/poster.jpg?token=secret-token",
            providerIds: { imdb: "tt123" },
          }),
          publicRemoteItem({
            id: "item.2",
            name: "Opaque film",
            type: "movie",
            poster: "http://media.example/private/other.jpg?token=secret-token",
          }),
        ],
        total: 3,
        cursor: "next-page",
        asOf: "2026-01-01T00:00:00.000Z",
        stale: false,
        capabilities: READ_ONLY_MEDIA_CAPABILITIES,
      };
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const manifestUrl = await issue(harness, ADULT);
  const first = await catalogOf(harness, manifestUrl, "movie", `rem.${REMOTE}.movie`);
  assert.deepEqual(first.metas.map((meta) => meta.id), ["tt123", remoteItemIdFor(REMOTE, "item.2")]);
  assert.deepEqual(harness.mediaServerCalls.browse[0]!.query, { mode: "titles", limit: "100", type: "movie" });
  assert.match(first.metas[0]!.poster, new RegExp(`/tv-addon/rart/${ADULT}/`));
  assert.match(first.metas[1]!.poster, new RegExp(`/tv-addon/rart/${ADULT}/`));
  const json = JSON.stringify(first);
  for (const secret of ["media.example", "secret-token", "private/poster"]) {
    assert.equal(json.includes(secret), false, `the catalogue leaks ${secret}`);
  }

  const second = await catalogOf(harness, manifestUrl, "movie", `rem.${REMOTE}.movie`, "skip=2");
  assert.deepEqual(second.metas.map((meta) => meta.id), [remoteItemIdFor(REMOTE, "item.2")]);
  assert.deepEqual(harness.mediaServerCalls.browse[1]!.query, { mode: "titles", limit: "100", type: "movie", cursor: "next-page" });

  const beforeCold = harness.mediaServerCalls.browse.length;
  assert.deepEqual((await catalogOf(harness, manifestUrl, "movie", `rem.${REMOTE}.movie`, "skip=99")).metas, []);
  assert.equal(harness.mediaServerCalls.browse.length, beforeCold, "a cold numeric skip makes no upstream call");

  const searched = await catalogOf(harness, manifestUrl, "movie", `find.rem.${REMOTE}.movie`, "search=matrix");
  assert.deepEqual(searched.metas.map((meta) => meta.id), ["tt404"]);
  assert.deepEqual(harness.mediaServerCalls.browse.at(-1)!.query, { mode: "titles", limit: "100", type: "movie", search: "matrix" });
});

test("two versions of one film are one title, and the next page still follows", async (t) => {
  const page = (items: PublicRemoteItem[], cursor?: string) => ({
    items, total: 4, ...(cursor ? { cursor } : {}),
    asOf: "2026-01-01T00:00:00.000Z", stale: false as const, capabilities: READ_ONLY_MEDIA_CAPABILITIES,
  });
  const harness = await mount({
    mediaServerBrowse: async (_authority, _libraryId, query) => (query as Record<string, unknown>).cursor === "next"
      ? page([publicRemoteItem({ id: "item.4", name: "Later", type: "movie" })])
      : page([
        publicRemoteItem({ id: "item.1", name: "Film", type: "movie", providerIds: { imdb: "tt500" } }),
        publicRemoteItem({ id: "item.2", name: "Film (4K)", type: "movie", providerIds: { imdb: "tt500" } }),
        publicRemoteItem({ id: "item.3", name: "Other", type: "movie" }),
      ], "next"),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const manifestUrl = await issue(harness, ADULT);
  const first = await catalogOf(harness, manifestUrl, "movie", `rem.${REMOTE}.movie`);
  assert.deepEqual(first.metas.map((meta) => meta.id), ["tt500", remoteItemIdFor(REMOTE, "item.3")]);
  // Stremio asks on from what it was shown: two titles.
  const second = await catalogOf(harness, manifestUrl, "movie", `rem.${REMOTE}.movie`, "skip=2");
  assert.deepEqual(second.metas.map((meta) => meta.id), [remoteItemIdFor(REMOTE, "item.4")]);
});

test("a remote catalogue answer is dropped when its grant is withdrawn while the page is pending", async (t) => {
  const pending = deferred();
  const harness = await mount({
    mediaServerBrowse: async () => {
      await pending.promise;
      return {
        items: [publicRemoteItem({ id: "item.1", name: "Film", type: "movie" })],
        total: 1,
        asOf: "2026-01-01T00:00:00.000Z",
        stale: false,
        capabilities: READ_ONLY_MEDIA_CAPABILITIES,
      };
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  const remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  harness.remoteLibraries.push(remote);
  const manifestUrl = await issue(harness, ADULT);
  const answer = catalogOf(harness, manifestUrl, "movie", `rem.${REMOTE}.movie`);
  while (harness.mediaServerCalls.browse.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  remote.enabled = false;
  pending.resolve();
  assert.deepEqual((await answer).metas, []);
});

test("remote series metadata lists every bounded episode page with signed artwork", async (t) => {
  const detail = publicRemoteItem({
    id: "series.1",
    name: "Remote Show",
    type: "series",
    year: 2022,
    overview: "A remote series",
    poster: "http://media.example/series-poster?token=secret",
    fanart: "http://media.example/series-background?token=secret",
    providerIds: { imdb: "tt777" },
  });
  const episodes: PublicRemoteItem[] = [
    publicRemoteItem({ id: "episode.1", name: "Pilot", type: "episode", season: 1, episode: 1, premiereDate: "2022-01-01" }),
    publicRemoteItem({ id: "episode.2", name: "Second", type: "episode", season: 1, episode: 2, premiereDate: "2022-01-08" }),
  ] as PublicRemoteItem[];
  const harness = await mount({
    mediaServerDetail: async (): Promise<MediaServerDetail> => ({
      item: detail,
      capabilities: READ_ONLY_MEDIA_CAPABILITIES,
    }),
    mediaServerEpisodes: async () => ({
      items: episodes,
      total: episodes.length,
      asOf: "2026-01-01T00:00:00.000Z",
      stale: false,
      capabilities: READ_ONLY_MEDIA_CAPABILITIES,
    }),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "series" }));
  const user = harness.users.find((entry) => entry.id === ADULT)!;
  const manifestUrl = await issue(harness, ADULT);
  const id = remoteItemIdFor(REMOTE, "series.1");
  const answer = await metaOf(harness, manifestUrl, "series", id);
  assert.equal(answer.meta?.name, "Remote Show");
  assert.equal(answer.meta?.poster, remoteArtUrlFor(harness, user, REMOTE, "series.1", "poster"));
  assert.equal(answer.meta?.background, remoteArtUrlFor(harness, user, REMOTE, "series.1", "background"));
  assert.deepEqual(answer.meta?.videos?.map((video) => video.id), [
    remoteItemIdFor(REMOTE, "episode.1"),
    remoteItemIdFor(REMOTE, "episode.2"),
  ]);
  assert.deepEqual(harness.mediaServerCalls.detail, [{ libraryId: REMOTE, itemId: "series.1" }]);
  assert.deepEqual(harness.mediaServerCalls.episodes[0]!.query, { limit: "100" });
  const text = JSON.stringify(answer);
  assert.equal(text.includes("media.example"), false);
  assert.equal(text.includes("secret"), false);
});

test("a media server's episodes come with what they are about and their picture", async (t) => {
  let asked: unknown;
  const harness = await mount({
    mediaServerDetail: async (): Promise<MediaServerDetail> => ({
      item: publicRemoteItem({ id: "series.1", name: "Remote Show", type: "series", providerIds: {} }),
      capabilities: READ_ONLY_MEDIA_CAPABILITIES,
    }),
    mediaServerEpisodes: async (_authority, _libraryId, _itemId, _query, _signal, options) => {
      asked = options;
      return {
        items: [
          publicRemoteItem({
            id: "episode.1", name: "Pilot", type: "episode", season: 1, episode: 1, providerIds: {},
            overview: "It starts at http://media.example/private.", poster: "http://media.example/still?token=secret",
          }),
          publicRemoteItem({ id: "episode.2", name: "Second", type: "episode", season: 1, episode: 2, providerIds: {} }),
        ],
        total: 2, asOf: "2026-01-01T00:00:00.000Z", stale: false, capabilities: READ_ONLY_MEDIA_CAPABILITIES,
      };
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "series" }));
  harness.mediaServerArtwork.set(`${REMOTE}\0episode.1\0Primary`, { type: "image/jpeg", bytes: Buffer.from("still") });
  const user = harness.users.find((entry) => entry.id === ADULT)!;
  const { meta } = await metaOf(harness, await issue(harness, ADULT), "series", remoteItemIdFor(REMOTE, "series.1"));
  const [pilot, second] = meta!.videos as unknown as Array<Record<string, string>>;
  assert.deepEqual(asked, { overviews: true });
  assert.match(pilot!.overview!, /^It starts at/);
  assert.equal(pilot!.overview!.includes("media.example"), false);
  assert.equal(pilot!.thumbnail, remoteArtUrlFor(harness, user, REMOTE, "episode.1", "poster"));
  assert.equal(await (await fetch(pilot!.thumbnail!)).text(), "still");
  assert.equal("thumbnail" in second!, false, "an episode without a picture names none");
  assert.equal("overview" in second!, false);
});

test("media-server text never carries the server's address to the TV", async (t) => {
  const leaky = "Film at media.example and http://media.example/private";
  const harness = await mount({
    mediaServerBrowse: async () => ({
      items: [publicRemoteItem({ id: "item.1", name: leaky, type: "movie", overview: `Overview ${leaky}` })],
      total: 1, asOf: "2026-01-01T00:00:00.000Z", stale: false, capabilities: READ_ONLY_MEDIA_CAPABILITIES,
    }),
    mediaServerList: async (_authority, _owner, libraryId, itemId) => [
      publicRemoteStream(libraryId, itemId, {
        sourceId: "source-1",
        title: `Version on media.example`,
        name: "media.example 4K",
        behaviorHints: { filename: "Film from media.example.mkv", videoSize: 1_000 },
      }),
    ],
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const manifestUrl = await issue(harness, ADULT);
  const page = await catalogOf(harness, manifestUrl, "movie", `rem.${REMOTE}.movie`);
  assert.equal(page.metas.length, 1);
  const sources = await streamsOf(harness, manifestUrl, "movie", remoteItemIdFor(REMOTE, "item.1"));
  for (const [label, answer] of [["catalogue", page], ["streams", sources]] as const) {
    assert.equal(JSON.stringify(answer).includes("media.example"), false, label);
  }
});

test("a remote search row pages, a series that never ends is cut off, and posters have their own budget", async (t) => {
  let episodeCalls = 0;
  const harness = await mount({
    lookups: new AddonLookupLimiter(Date.now, 1_000),
    remoteArtLookups: new AddonLookupLimiter(Date.now, 1),
    mediaServerDetail: async (): Promise<MediaServerDetail> => ({
      item: publicRemoteItem({ id: "series.1", name: "Endless", type: "series" }),
      capabilities: READ_ONLY_MEDIA_CAPABILITIES,
    }),
    mediaServerEpisodes: async () => {
      episodeCalls += 1;
      return {
        items: [publicRemoteItem({ id: "episode.1", name: "Same", type: "episode", season: 1, episode: 1 })] as PublicRemoteItem[],
        total: 1_000_000, cursor: `cursor-${episodeCalls}`,
        asOf: "2026-01-01T00:00:00.000Z", stale: false, capabilities: READ_ONLY_MEDIA_CAPABILITIES,
      };
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "series" }));
  harness.mediaServerArtwork.set(`${REMOTE}\0item.1\0Primary`, { type: "image/jpeg", bytes: Buffer.from("p") });
  const manifestUrl = await issue(harness, ADULT);
  const manifest = await (await fetch(manifestUrl)).json() as { catalogs: Array<{ id: string; extra: Array<{ name: string }> }> };
  const twin = manifest.catalogs.find((entry) => entry.id === `find.rem.${REMOTE}.series`)!;
  assert.deepEqual(twin.extra.map((entry) => entry.name), ["search", "skip"]);

  const meta = await metaOf(harness, manifestUrl, "series", remoteItemIdFor(REMOTE, "series.1"));
  assert.equal(meta.meta?.videos?.length, 1);
  assert.ok(episodeCalls <= 2, `a page with no new episode ends the listing, not after ${episodeCalls} pages`);

  const adult = harness.users.find((entry) => entry.id === ADULT)!;
  const url = remoteArtUrlFor(harness, adult, REMOTE, "item.1", "poster");
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(url)).status, 429, "posters spend a budget of their own");
});

test("a series whose provider stalls answers with the episodes read before the deadline", async (t) => {
  let calls = 0;
  const harness = await mount({
    remoteEpisodesDeadlineMs: 100,
    mediaServerDetail: async (): Promise<MediaServerDetail> => ({
      item: publicRemoteItem({ id: "series.1", name: "Slow", type: "series" }),
      capabilities: READ_ONLY_MEDIA_CAPABILITIES,
    }),
    mediaServerEpisodes: async (_authority, _library, _item, _query, signal) => {
      calls += 1;
      if (calls === 1) {
        return {
          items: [publicRemoteItem({ id: "episode.1", name: "One", type: "episode", season: 1, episode: 1 })] as PublicRemoteItem[],
          total: 2, cursor: "next",
          asOf: "2026-01-01T00:00:00.000Z", stale: false, capabilities: READ_ONLY_MEDIA_CAPABILITIES,
        };
      }
      // The second page never comes; only the signal ends it.
      return new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the deadline never aborted the page")), 3_000);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      });
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "series" }));
  const manifestUrl = await issue(harness, ADULT);
  const started = Date.now();
  const meta = await metaOf(harness, manifestUrl, "series", remoteItemIdFor(REMOTE, "series.1"));
  assert.ok(Date.now() - started < 2_000, "the page in flight is cut off at the deadline");
  assert.equal(meta.meta?.videos?.length, 1);
});

test("a film from a Jellyfin row is looked up by the title the row showed", async (t) => {
  const harness = await mount({
    mediaServerBrowse: async () => ({
      items: [publicRemoteItem({ id: "item.1", name: "Deep Catalogue Film", type: "movie", providerIds: { imdb: "tt7654321" } })],
      total: 1, asOf: "2026-01-01T00:00:00.000Z", stale: false, capabilities: READ_ONLY_MEDIA_CAPABILITIES,
    }),
    mediaServerMatched: async (_authority, _owner, libraryId, _type, _id, _signal, name) =>
      name === "Deep Catalogue Film" ? [publicRemoteStream(libraryId, "item.1", { sourceId: "source-deep" })] : [],
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const manifestUrl = await issue(harness, ADULT);
  const page = await catalogOf(harness, manifestUrl, "movie", `rem.${REMOTE}.movie`);
  assert.deepEqual(page.metas.map((meta) => meta.id), ["tt7654321"]);
  const sources = await streamsOf(harness, manifestUrl, "movie", "tt7654321");
  assert.equal(sources.streams.filter((stream) => stream.url.includes("/tv-addon/media/")).length, 1);
  assert.equal(harness.mediaServerCalls.matched[0]?.name, "Deep Catalogue Film");
});

test("a media-server ticket finds its version again once the listed source has expired", async (t) => {
  let listing = 0;
  const harness = await mount({
    tickets: () => new AddonMediaTickets(() => Date.now() + 1_000),
    mediaServerList: async (_authority, _owner, libraryId, itemId) => {
      listing += 1;
      return [
        publicRemoteStream(libraryId, itemId, { sourceId: `other-${listing}`, stableKey: "stable-other" }),
        publicRemoteStream(libraryId, itemId, { sourceId: `source-${listing}`, stableKey: "stable-chosen" }),
      ];
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  const remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  harness.remoteLibraries.push(remote);
  const manifestUrl = await issue(harness, ADULT);
  const listed = await streamsOf(harness, manifestUrl, "movie", remoteItemIdFor(REMOTE, "movie.1"));
  const chosen = listed.streams[1]!.url;
  // Half an hour later the listed "source-1" is gone; a fresh listing names it "source-2".
  for (const id of ["other-2", "source-2"]) {
    harness.validResources.add(id);
    harness.resourceStreams.set(id, { url: `media-server:${id}` });
  }
  const opened = await fetch(chosen, { redirect: "manual" });
  assert.equal(opened.status, 302);
  assert.equal(harness.mediaStreams.at(-1)!.stream.url, "media-server:source-2", "the same version, not its neighbour");
  assert.equal(harness.mediaServerCalls.list.length, 2);

  // A new listing runs as the account stands now: a withdrawn library is not asked again.
  remote.enabled = false;
  const other = await fetch(listed.streams[0]!.url, { redirect: "manual" });
  assert.equal(other.status, 404);
  assert.equal(harness.mediaServerCalls.list.length, 2);
});

test("remote artwork is installation-bound, account-bound and reads through the image lane", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  const remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  harness.remoteLibraries.push(remote);
  harness.mediaServerArtwork.set(`${REMOTE}\0item.1\0Primary`, { type: "image/jpeg", bytes: Buffer.from("remote-poster") });
  const adultManifest = await issue(harness, ADULT);
  assert.ok(adultManifest);
  const adult = harness.users.find((entry) => entry.id === ADULT)!;
  const url = remoteArtUrlFor(harness, adult, REMOTE, "item.1", "poster");
  const valid = await fetch(url);
  assert.equal(valid.status, 200);
  assert.equal(valid.headers.get("content-type"), "image/jpeg");
  assert.equal(valid.headers.get("cache-control"), "private, no-cache");
  const etag = valid.headers.get("etag");
  assert.ok(etag);
  assert.equal(await valid.text(), "remote-poster");
  const cached = await fetch(url, { headers: { "if-none-match": etag! } });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get("cache-control"), "private, no-cache");
  assert.deepEqual(harness.mediaServerCalls.artwork[0], {
    libraryId: REMOTE,
    itemId: "item.1",
    imageType: "Primary",
    options: { size: "tile" },
  });

  const wrong = new URL(url);
  wrong.pathname = `${wrong.pathname.slice(0, -1)}${wrong.pathname.endsWith("A") ? "B" : "A"}`;
  assert.equal((await fetch(wrong)).status, 404);
  const wrongGeneration = new URL(url);
  wrongGeneration.searchParams.set("c", "3");
  assert.equal((await fetch(wrongGeneration)).status, 400);

  await issue(harness, OTHER);
  const other = harness.users.find((entry) => entry.id === OTHER)!;
  assert.equal((await fetch(remoteArtUrlFor(harness, other, REMOTE, "item.1", "poster"))).status, 404);

  remote.enabled = false;
  assert.equal((await fetch(url, { headers: { "if-none-match": etag! } })).status, 404);
  remote.enabled = true;
  assert.equal((await fetch(url)).status, 200);

  await issue(harness, ADULT);
  assert.equal((await fetch(url)).status, 404, "a rotated installation invalidates the signature");
});

test("IMDb streams run remote matches in parallel, bounded and before addon sources", async (t) => {
  const secondStarted = deferred();
  let active = 0;
  let maximum = 0;
  const harness = await mount({
    immediateMatch: true,
    remoteLookupTimeoutMs: 25,
    remoteStreams: async () => [{
      url: "https://addon.example/film.mp4",
      addonKey: "remote",
      addonName: "Addon",
      behaviorHints: { filename: "film.mp4" },
    }],
    mediaServerMatched: async (_authority, _owner, libraryId, _type, _id, signal) => {
      active += 1;
      maximum = Math.max(maximum, active);
      try {
        if (libraryId === REMOTE) {
          await secondStarted.promise;
          return [publicRemoteStream(REMOTE, "movie.1")];
        }
        secondStarted.resolve();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        if (signal?.aborted) throw new Error("deadline");
        return [publicRemoteStream(libraryId, "late")];
      } finally {
        active -= 1;
      }
    },
    mediaServerList: async (_authority, _owner, libraryId) => [publicRemoteStream(libraryId, "episode.1", {
      sourceId: "source-list",
      title: "Listed version",
      behaviorHints: { filename: "episode.mkv", videoSize: 1_000 },
    })],
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION), mediaConnection(CONNECTION_TWO));
  harness.remoteLibraries.push(
    remoteLibrary(REMOTE, CONNECTION, { type: "movie", order: 1 }),
    remoteLibrary(REMOTE_TWO, CONNECTION_TWO, { type: "movie", order: 2 }),
  );
  harness.addons.push(addon("remote", "Addon", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const listing = await streamsOf(harness, manifestUrl, "movie", "tt1");
  assert.equal(listing.streams.length, 3);
  assert.deepEqual(listing.streams.map((stream) => stream.behaviorHints?.filename), ["Heat.mkv", "remote.mkv", "film.mp4"]);
  assert.equal(maximum, 2, "at most two remote libraries are matched at once");
  assert.deepEqual(harness.mediaServerCalls.matched.map((call) => call.libraryId), [REMOTE, REMOTE_TWO]);
  assert.equal(listing.streams[1]!.name, "Stremio Offline\n1080p");
  assert.match(listing.streams[1]!.title, /Remote original/);
  assert.match(listing.streams[1]!.title, /Library 1/);
  assert.match(listing.streams[1]!.title, /H\.264/);
  assert.match(listing.streams[1]!.title, /Subtitles: CS/);
  assert.equal(listing.streams[1]!.behaviorHints?.notWebReady, true);
  const ticketId = new URL(listing.streams[1]!.url).pathname.split("/").at(-1)!;
  assert.equal(harness.tickets.get(ticketId)?.kind, "media-server");

  harness.mediaServerCalls.matched.length = 0;
  harness.mediaServerCalls.list.length = 0;
  const remoteId = remoteItemIdFor(REMOTE, "episode.1");
  const direct = await streamsOf(harness, manifestUrl, "movie", remoteId);
  assert.equal(direct.streams.length, 1);
  assert.deepEqual(harness.mediaServerCalls.list, [{ libraryId: REMOTE, itemId: "episode.1" }]);
  assert.deepEqual(harness.mediaServerCalls.matched, []);
  assert.match(direct.streams[0]!.title, /Listed version/);
});

test("a media-server ticket reuses one proxied resource and stops when its library is withdrawn", async (t) => {
  const harness = await mount({
    // Tickets are issued a moment after the listing made its owner, as on a real NAS.
    tickets: () => new AddonMediaTickets(() => Date.now() + 1_000),
    mediaServerList: async (_authority, _owner, libraryId, itemId) => [
      publicRemoteStream(libraryId, itemId, { sourceId: "source-play", title: "Playable remote" }),
    ],
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  const remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  harness.remoteLibraries.push(remote);
  const manifestUrl = await issue(harness, ADULT);
  const source = await streamsOf(harness, manifestUrl, "movie", remoteItemIdFor(REMOTE, "movie.1"));
  assert.equal(source.streams.length, 1);
  const ticketId = new URL(source.streams[0]!.url).pathname.split("/").at(-1)!;
  assert.equal(harness.tickets.get(ticketId)?.kind, "media-server");
  harness.validResources.add("source-play");
  harness.resourceStreams.set("source-play", { url: "media-server:source-play" });

  const first = await fetch(source.streams[0]!.url, { redirect: "manual" });
  assert.equal(first.status, 302);
  const location = first.headers.get("location")!;
  assert.match(location, /\/api\/media\/media_1\?airplay=/);
  assert.equal(harness.grants.at(-1)?.playbackId, "addon-media_1");
  assert.equal(harness.playbackCounts.length, 1);
  // The sealed source refuses an owner that outlives the one it was listed for.
  assert.ok(harness.mediaStreams.at(-1)!.owner.expiresAt <= harness.tickets.get(ticketId)!.owner.expiresAt);

  const second = await fetch(source.streams[0]!.url, { redirect: "manual" });
  assert.equal(second.status, 302);
  assert.equal(second.headers.get("location"), location);
  assert.equal(harness.playbackCounts.length, 1, "a reopened ticket is the same viewing");

  assert.equal(harness.grants.at(-1)?.live?.(), true);
  remote.enabled = false;
  assert.equal(harness.grants.at(-1)?.live?.(), false);
  assert.equal((await fetch(source.streams[0]!.url, { redirect: "manual" })).status, 404);
});

test("a Jellyfin source lists and serves its external subtitles through the TV addon", async (t) => {
  const czechText = Buffer.from([
    0x50, 0xf8, 0xed, 0x6c, 0x69, 0x9a, 0x20, 0x9e, 0x6c, 0x75,
    0x9d, 0x6f, 0x75, 0xe8, 0x6b, 0xfd, 0x20, 0x6b, 0xf9, 0xf2,
  ]);
  let harness!: Harness;
  harness = await mount({
    mediaServerList: async (_authority, owner, libraryId, itemId) => {
      const account = harness.users.find((entry) => entry.id === owner.userId)!;
      return [remoteSourceWithSubtitles(harness, account, owner, libraryId, itemId, [
        { index: 0, lang: "cze", title: "Provider Czech" },
        { index: 1, lang: "eng", title: "Provider English" },
      ], { sourceId: "source-subtitles", stableKey: "stable-subtitles" })];
    },
    mediaServerReadSubtitle: async () => ({
      bytes: Buffer.concat([
        Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n"),
        czechText,
        Buffer.from("\n"),
      ]),
      contentType: "application/x-subrip",
    }),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const listed = await streamsOf(harness, await issue(harness, ADULT), "movie", remoteItemIdFor(REMOTE, "movie.1"));
  const stream = listed.streams[0]!;
  assert.deepEqual(stream.subtitles?.map((subtitle) => subtitle.lang).sort(), ["cze", "eng"]);
  assert.equal(JSON.stringify(stream.subtitles).includes("media.example"), false);
  assert.equal(JSON.stringify(stream.subtitles).includes("Provider"), false);

  const response = await fetch(stream.subtitles!.find((subtitle) => subtitle.lang === "cze")!.url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/vtt; charset=utf-8");
  const body = await response.text();
  assert.ok(body.startsWith("WEBVTT"));
  assert.ok(body.includes("Příliš žluťoučký kůň"));
  assert.equal(body.includes("media.example"), false);
  assert.equal(harness.mediaServerCalls.readSubtitle.length, 1);
  assert.equal(harness.mediaServerCalls.readSubtitle[0]!.subtitleIndex, 0);
});

test("a media-server subtitle stops working when its remote library is withdrawn after listing", async (t) => {
  let harness!: Harness;
  harness = await mount({
    mediaServerList: async (_authority, owner, libraryId, itemId) => {
      const account = harness.users.find((entry) => entry.id === owner.userId)!;
      return [remoteSourceWithSubtitles(harness, account, owner, libraryId, itemId, [{ index: 0, lang: "eng" }], {
        sourceId: "source-withdrawn",
        stableKey: "stable-withdrawn",
      })];
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  const remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  harness.remoteLibraries.push(remote);
  const listed = await streamsOf(harness, await issue(harness, ADULT), "movie", remoteItemIdFor(REMOTE, "movie.1"));
  const subtitleUrl = listed.streams[0]!.subtitles![0]!.url;

  remote.enabled = false;
  assert.equal((await fetch(subtitleUrl)).status, 404);
  assert.equal(harness.mediaServerCalls.readSubtitle.length, 0);
});

test("a remote library withdrawn while a media-server subtitle is read refuses the bytes", async (t) => {
  let harness!: Harness;
  harness = await mount({
    mediaServerList: async (_authority, owner, libraryId, itemId) => {
      const account = harness.users.find((entry) => entry.id === owner.userId)!;
      return [remoteSourceWithSubtitles(harness, account, owner, libraryId, itemId, [{ index: 0, lang: "eng" }], {
        sourceId: "source-in-flight",
        stableKey: "stable-in-flight",
      })];
    },
    mediaServerReadSubtitle: async () => {
      harness.remoteLibraries[0]!.enabled = false;
      return { bytes: Buffer.from("WEBVTT\n\nEnglish\n"), contentType: "text/vtt" };
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const listed = await streamsOf(harness, await issue(harness, ADULT), "movie", remoteItemIdFor(REMOTE, "movie.1"));

  assert.equal((await fetch(listed.streams[0]!.subtitles![0]!.url)).status, 404);
  assert.equal(harness.mediaServerCalls.readSubtitle.length, 1);
});

test("a media-server subtitle finds its version again after the listed source expires", async (t) => {
  let listing = 0;
  let harness!: Harness;
  harness = await mount({
    mediaServerList: async (_authority, owner, libraryId, itemId) => {
      listing += 1;
      const account = harness.users.find((entry) => entry.id === owner.userId)!;
      return [remoteSourceWithSubtitles(harness, account, owner, libraryId, itemId, [{ index: 0, lang: "eng" }], {
        sourceId: `source-${listing}`,
        stableKey: "stable-relisted",
      })];
    },
    mediaServerReadSubtitle: async () => ({
      bytes: Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nRelisted\n"),
      contentType: "application/x-subrip",
    }),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const listed = await streamsOf(harness, await issue(harness, ADULT), "movie", remoteItemIdFor(REMOTE, "movie.1"));
  const subtitleUrl = listed.streams[0]!.subtitles![0]!.url;
  harness.validResources.delete("source-1");

  const response = await fetch(subtitleUrl);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Relisted/);
  assert.equal(listing, 2);
  assert.equal(harness.mediaServerCalls.readSubtitle.length, 1);
  assert.equal(harness.mediaServerCalls.readSubtitle[0]!.subtitleIndex, 0);
});

test("a media-server subtitle ticket cannot play through the TV media route", async (t) => {
  let harness!: Harness;
  harness = await mount({
    mediaServerList: async (_authority, owner, libraryId, itemId) => {
      const account = harness.users.find((entry) => entry.id === owner.userId)!;
      return [remoteSourceWithSubtitles(harness, account, owner, libraryId, itemId, [{ index: 0, lang: "eng" }], {
        sourceId: "source-wrong-route",
        stableKey: "stable-wrong-route",
      })];
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const listed = await streamsOf(harness, await issue(harness, ADULT), "movie", remoteItemIdFor(REMOTE, "movie.1"));
  const file = new URL(listed.streams[0]!.subtitles![0]!.url).pathname.split("/").at(-1)!;
  const subtitleId = file.slice(0, -4);
  assert.equal((await fetch(`${harness.base}/tv-addon/media/${subtitleId}`)).status, 404);
});

test("media-server subtitle requests are limited per installation", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  await issue(harness, ADULT);
  const account = harness.users.find((entry) => entry.id === ADULT)!;
  const sid = addonInstallationSid(account)!;
  const owner = { userId: ADULT, sid, expiresAt: Date.now() + 12 * 60 * 60_000 };
  const source = remoteSourceWithSubtitles(harness, account, owner, REMOTE, "movie.1", [{ index: 0, lang: "eng" }], {
    sourceId: "source-limited",
    stableKey: "stable-limited",
  });
  const ticket = harness.tickets.issue({
    kind: "media-server-subtitle",
    owner,
    sourceId: source.sourceId,
    libraryId: REMOTE,
    stableKey: source.stableKey,
    lookup: { item: "movie.1" },
    subtitleIndex: 0,
    language: "en",
    scope: "movie",
  })!;
  const url = `${harness.base}/tv-addon/subtitle/${ticket.id}.vtt`;
  for (let request = 1; request <= 120; request += 1) {
    assert.equal((await fetch(url)).status, 200, `request ${request}`);
  }
  const limited = await fetch(url);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal(harness.mediaServerCalls.readSubtitle.length, 120);
});

test("the TV manifest mirrors every granted catalogue addon as its own row", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const sosac = catalogueAddon("sosac", "Sosáč", [ADULT]);
  harness.addons.push(
    sosac,
    catalogueAddon("ungranted", "Not granted", [OTHER]),
    catalogueAddon("sources-only", "Sources only", [ADULT], { role: "source" }),
    catalogueAddon("child-only", "Child only", [CHILD]),
  );

  const manifest = await (await fetch(await issue(harness, ADULT))).json() as {
    catalogs: Array<{ id: string; name: string; extra: unknown[] }>;
    resources: Array<string | { name: string; idPrefixes: string[] }>;
    idPrefixes: string[];
    types: string[];
  };
  const mirrorId = addonCatalogueId("sosac", "popular");
  assert.deepEqual(manifest.catalogs.map((entry) => entry.id), [
    `lib.${LIBRARY}.movie`,
    `lib.${LIBRARY}.series`,
    `lib.${NESTED}.movie`,
    `lib.${NESTED}.series`,
    mirrorId,
    `find.lib.${LIBRARY}.movie`,
    `find.lib.${LIBRARY}.series`,
    `find.lib.${NESTED}.movie`,
    `find.lib.${NESTED}.series`,
    `find.${mirrorId}`,
  ]);
  const mirrored = manifest.catalogs.find((entry) => entry.id === mirrorId)!;
  assert.equal(mirrored.name, "Sosáč – Populární");
  assert.deepEqual(mirrored.extra, [
    { name: "genre", isRequired: true, options: ["All", "Akční", "Komedie"] },
    { name: "skip" },
  ]);
  const meta = manifest.resources.find((entry): entry is { name: string; idPrefixes: string[] } =>
    typeof entry !== "string" && entry.name === "meta")!;
  const stream = manifest.resources.find((entry): entry is { name: string; idPrefixes: string[] } =>
    typeof entry !== "string" && entry.name === "stream")!;
  assert.deepEqual(meta.idPrefixes, ["soff:", "soffr:", "sosac:"]);
  assert.deepEqual(stream.idPrefixes, ["tt", "soff:", "soffr:", "sosac:"]);
  assert.deepEqual(manifest.idPrefixes, ["tt", "soff:", "soffr:", "sosac:"]);
  assert.equal(meta.idPrefixes.filter((prefix) => prefix === "tt").length, 0);

  const child = harness.users.find((entry) => entry.id === CHILD)!;
  child.catalogue = false;
  const childManifest = await (await fetch(await issue(harness, ADMIN, CHILD))).json() as {
    catalogs: Array<{ id: string; name: string }>;
  };
  assert.equal(childManifest.catalogs.some((entry) => entry.name?.startsWith("Child only – ")), false);
  assert.equal(childManifest.catalogs.some((entry) => entry.id.startsWith("ad.")), false);
});

test("TV catalog rows use the catalog order while metadata ownership keeps the streams order", async (t) => {
  const harness = await mount({
    titleMeta: async (type, id) => ({
      id,
      type,
      name: "Shared title",
      background: "https://art.example/shared.jpg",
    }),
  });
  t.after(harness.close);
  const shared = (key: string, name: string): AddonRecord => {
    const record = catalogueAddon(key, name, [ADULT]);
    record.manifest = {
      ...record.manifest,
      idPrefixes: ["shared:"],
      resources: (record.manifest.resources ?? []).map((resource) =>
        typeof resource === "object" && resource.name === "meta"
          ? { ...resource, idPrefixes: ["shared:"] }
          : resource),
    };
    return record;
  };
  const first = shared("first", "First");
  const second = shared("second", "Second");
  harness.addons.push(first, second);
  harness.addonOrder.set(ADULT, ["first", "second"]);
  harness.setInstanceAddonOrders({ catalogs: ["second", "first"] });

  const manifestUrl = await issue(harness, ADULT);
  const manifest = await (await fetch(manifestUrl)).json() as { catalogs: Array<{ id: string }> };
  assert.deepEqual(
    manifest.catalogs.map((catalog) => catalog.id).filter((id) => id.startsWith("ad.")),
    [addonCatalogueId("second", "popular"), addonCatalogueId("first", "popular")],
  );

  const detail = await metaOf(harness, manifestUrl, "movie", "shared:1");
  const owner = new URL(detail.meta!.background).pathname.split("/").at(-3)!;
  assert.equal(Buffer.from(owner, "base64url").toString(), "first");
});

test("the manifest puts the account's Home rows first and keeps the rest for Discover", async (t) => {
  const feedId = homeCatalogRowId("feed", "movie", "popular");
  const listId = homeListRowId("favourites");
  const harness = await mount({
    homeOrder: [
      { id: "resume", kind: "builtin" },
      { id: "favorites", kind: "builtin" },
      { id: feedId, kind: "feed", title: "Feed · Popular", feed: { addonKey: "feed", type: "movie", catalogId: "popular" } },
      { id: listId, kind: "list", title: "Family list" },
      { id: "recent", kind: "builtin" },
    ],
  });
  t.after(harness.close);
  harness.uiLanguages.set(ADULT, "cs");
  harness.addons.push(
    catalogueAddon("feed", "Feed", [ADULT]),
    catalogueAddon("other", "Other", [ADULT]),
  );

  const manifestUrl = await issue(harness, ADULT);
  const response = await fetch(manifestUrl);
  const manifest = await response.json() as {
    catalogs: Array<{ id: string; name: string; extra: Array<{ name: string; isRequired?: boolean; options?: string[] }> }>;
  };
  const feed = addonCatalogueId("feed", "popular");
  const other = addonCatalogueId("other", "popular");
  assert.deepEqual(manifest.catalogs.map((entry) => entry.id), [
    homeCatalogId("favorites"),
    feed,
    homeCatalogId(listId),
    homeCatalogId("recent"),
    `lib.${LIBRARY}.movie`,
    `lib.${LIBRARY}.series`,
    `lib.${NESTED}.movie`,
    `lib.${NESTED}.series`,
    other,
    `find.lib.${LIBRARY}.movie`,
    `find.lib.${LIBRARY}.series`,
    `find.lib.${NESTED}.movie`,
    `find.lib.${NESTED}.series`,
    `find.${other}`,
  ]);
  assert.equal(manifest.catalogs[0]!.name, "Oblíbené");
  assert.equal(manifest.catalogs.find((entry) => entry.id === homeCatalogId(listId))!.name, "Family list");
  assert.deepEqual(manifest.catalogs[0]!.extra, [{ name: "skip" }]);
  assert.equal(manifest.catalogs.some((entry) => entry.id === homeCatalogId("resume")), false);
  assert.equal(manifest.catalogs.some((entry) => entry.id === `find.${feed}`), false, "a Home feed is not searched twice");
  assert.deepEqual(manifest.catalogs.find((entry) => entry.id === other)!.extra, [
    { name: "genre", isRequired: true, options: ["Vše", "Akční", "Komedie"] },
    { name: "skip" },
  ]);
  assert.equal(harness.actAsInstallationCalls.length, 1);
  assert.equal(harness.homeOrderCalls.length, 1);
  assert.equal(harness.actAsInstallationCalls[0]!.req, harness.homeOrderCalls[0]);
});

test("a discover-only addon catalogue that requires genre keeps its extras unchanged", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const addon = catalogueAddon("required", "Required", [ADULT]);
  addon.manifest.catalogs = [{
    type: "movie",
    id: "genre",
    name: "Genre",
    extra: [
      { name: "genre", isRequired: true, options: ["Drama", "Comedy"] },
      { name: "skip" },
      { name: "search" },
    ],
  }];
  harness.addons.push(addon);

  const manifest = await (await fetch(await issue(harness, ADULT))).json() as {
    catalogs: Array<{ id: string; extra: Array<{ name: string; isRequired?: boolean; options?: string[] }> }>;
  };
  const catalogId = addonCatalogueId("required", "genre");
  const row = manifest.catalogs.find((entry) => entry.id === catalogId)!;
  assert.deepEqual(row.extra, [
    { name: "genre", isRequired: true, options: ["Drama", "Comedy"] },
    { name: "skip" },
    { name: "search" },
  ]);
  assert.equal(JSON.stringify(row).includes("All"), false);
  // A search request carries no genre, so a catalogue requiring one gets no search twin.
  assert.equal(manifest.catalogs.some((entry) => entry.id === `find.${catalogId}`), false);
});

test("a Home catalogue maps cards to safe metas and applies library ancestry", async (t) => {
  const imageId = "a".repeat(32);
  const row: HomeRow = {
    status: "ok",
    hasMore: false,
    items: [
      { kind: "discovery", key: "movie:tt100", type: "movie", id: "tt100", name: "Discovery", title: "Discovery", poster: `/api/image/${imageId}` },
      { kind: "favorite-catalogue", key: "favorite", type: "movie", id: "sosac:1", name: "Catalogue favourite" },
      { kind: "list-title", key: "list", type: "movie", id: "tt101", name: "List title", title: "List title", available: [] },
      { kind: "episode", key: "episode", followId: "f1", type: "series", metaId: "tt102", name: "Episode", season: 1, episode: 2, released: "2026-01-01" },
      { kind: "favorite", key: "favorite-title", path: `${LIBRARY}/Bound 103`, itemKind: "folder", label: "Favourite label", title: { type: "movie", id: "tt103" } },
      { kind: "favorite", key: "favorite-bound", path: `${LIBRARY}/Tom & Jerry`, itemKind: "folder", label: "Bound", title: { type: "movie", id: "tt777" } },
      { kind: "favorite", key: "favorite-file", path: `${LIBRARY}/Heat/Heat.mkv`, itemKind: "file", label: "Heat" },
      { kind: "tonight", key: "tonight-title", path: `${LIBRARY}/Bound 105`, itemKind: "folder", label: "Tonight label", libraryId: LIBRARY, title: { type: "movie", id: "tt105" } },
      { kind: "tonight", key: "tonight-file", path: `${LIBRARY}/Tom & Jerry/Tom.mkv`, itemKind: "file", label: "Tom", libraryId: LIBRARY },
      { kind: "recent", key: "recent", path: `${LIBRARY}/Show/Season 1/Show.S01E02.mkv`, label: "Show", addedAt: "2026-01-01", libraryId: LIBRARY },
      { kind: "completed", key: "completed", title: "Mapped", path: `${LIBRARY}/Mapped/file.mkv`, completedAt: "2026-01-01" },
      { kind: "resume-file", key: "resume", title: "Heat", path: `${LIBRARY}/Heat/Heat.mkv`, progress: { position: 1, duration: 2 }, updatedAt: "2026-01-01", forgetKeys: [] },
      { kind: "favorite", key: "hidden", path: `${LIBRARY}/Jak nas vidi svet/file.mkv`, itemKind: "file", label: "Hidden" },
      { kind: "remote", key: "remote", title: "Remote", provider: "jellyfin", libraryId: "remote", libraryName: "Remote", itemId: "r1", itemType: "movie", updatedAt: "2026-01-01" },
      { kind: "confirm", key: "confirm", libraryId: LIBRARY, library: "Media", label: "Confirm", path: "Confirm", candidate: { name: "Confirm" } },
      { kind: "discovery", key: "movie:foreign", type: "movie", id: "foreign:1", name: "Foreign", title: "Foreign" },
      { kind: "discovery", key: "movie:tt100", type: "movie", id: "tt100", name: "Duplicate", title: "Duplicate" },
    ] as HomeCard[],
  };
  const harness = await mount({
    homeRow: async () => row,
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
  harness.hidden.add(`${LIBRARY}/Jak nas vidi svet`);

  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
  assert.deepEqual(listing.metas.map((entry) => `${entry.type}:${entry.id}`), [
    "movie:tt100",
    "movie:sosac:1",
    "movie:tt101",
    "series:tt102",
    "movie:tt103",
    // A favourite bound to a catalogue id still draws as its library title, poster included.
    `movie:${soffIdFor(`${LIBRARY}/Tom & Jerry`)}`,
    "movie:tt1",
    "movie:tt105",
    "series:tt2",
    "movie:tt42",
  ]);
  assert.equal(listing.metas.find((entry) => entry.id === "tt1")?.name, "Heat");
  assert.match(listing.metas.find((entry) => entry.id === "tt1")!.poster, /\/tv-addon\/image\//);
  assert.match(listing.metas[0]!.poster, /\/tv-addon\/art\//);
  assert.equal(listing.metas.filter((entry) => entry.id === "tt100").length, 1);
  assert.equal(harness.homeRowCalls.length, 1);
  assert.equal(harness.homeRowCalls[0]!.options.remote, true);
  assert.equal(harness.homeRowCalls[0]!.req, harness.actAsInstallationCalls.at(-1)!.req);

  const skipped = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"), "skip=100");
  assert.deepEqual(skipped.metas, []);
  assert.equal(harness.homeRowCalls.length, 1);
});

test("a Home row maps remote cards to safe TV metas", async (t) => {
  const harness = await mount({
    homeRow: async () => ({
      status: "ok",
      hasMore: false,
      items: [
        {
          kind: "remote", key: "movie", title: "Remote movie", provider: "jellyfin", libraryId: REMOTE,
          libraryName: "Remote", itemId: "movie.1", itemType: "movie",
          identity: { type: "movie", id: "tt1234567" },
          poster: "http://media.example/private/poster.jpg", updatedAt: "2026-01-01",
        },
        {
          kind: "remote", key: "series", title: "Remote series", provider: "jellyfin", libraryId: REMOTE,
          libraryName: "Remote", itemId: "series.1", itemType: "series", updatedAt: "2026-01-01",
        },
        {
          kind: "remote", key: "episode", title: "Episode title", provider: "jellyfin", libraryId: REMOTE,
          libraryName: "Remote", itemId: "episode.1", itemType: "episode",
          identity: { type: "series", id: "tt7654321" }, seriesName: "Remote show", updatedAt: "2026-01-01",
        },
        {
          kind: "remote", key: "opaque-episode", title: "Opaque episode", provider: "jellyfin", libraryId: REMOTE,
          libraryName: "Remote", itemId: "episode.2", itemType: "episode", updatedAt: "2026-01-01",
        },
      ] satisfies HomeCard[],
    }),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "mixed" }));
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
  assert.deepEqual(
    listing.metas.map((entry) => `${entry.type}:${entry.id}`),
    ["movie:tt1234567", `series:${remoteItemIdFor(REMOTE, "series.1")}`, "series:tt7654321"],
  );
  assert.deepEqual(listing.metas.map((entry) => entry.name), ["Remote movie", "Remote series", "Remote show"]);
  assert.match(listing.metas[1]!.poster, new RegExp(`/tv-addon/rart/${ADULT}/`));
  assert.equal(JSON.stringify(listing).includes("media.example"), false);
});

test("a Home row hides remote cards from libraries the account cannot see", async (t) => {
  const harness = await mount({
    homeRow: async () => ({
      status: "ok",
      hasMore: false,
      items: [
        {
          kind: "remote", key: "visible", title: "Visible", provider: "jellyfin", libraryId: REMOTE,
          libraryName: "Remote", itemId: "movie.1", itemType: "movie",
          identity: { type: "movie", id: "tt1234567" }, updatedAt: "2026-01-01",
        },
        {
          kind: "remote", key: "disabled", title: "Disabled", provider: "jellyfin", libraryId: REMOTE_TWO,
          libraryName: "Remote two", itemId: "movie.2", itemType: "movie",
          identity: { type: "movie", id: "tt7654321" }, updatedAt: "2026-01-01",
        },
        {
          kind: "remote", key: "missing", title: "Missing", provider: "jellyfin",
          libraryId: "rlib_00000000000000000000000000000009", libraryName: "Missing", itemId: "movie.3",
          itemType: "movie", identity: { type: "movie", id: "tt1111111" }, updatedAt: "2026-01-01",
        },
      ] satisfies HomeCard[],
    }),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(
    remoteLibrary(REMOTE, CONNECTION, { type: "movie" }),
    remoteLibrary(REMOTE_TWO, CONNECTION, { type: "movie", enabled: false }),
  );
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
  assert.deepEqual(listing.metas.map((entry) => entry.id), ["tt1234567"]);
});

test("a Home row drops a remote card when its library is withdrawn during the build", async (t) => {
  const harness = await mount({
    homeRow: async () => ({
      status: "ok",
      hasMore: false,
      items: [{
        kind: "remote", key: "movie", title: "Remote movie", provider: "jellyfin", libraryId: REMOTE,
        libraryName: "Remote", itemId: "movie.1", itemType: "movie",
        identity: { type: "movie", id: "tt1234567" }, updatedAt: "2026-01-01",
      }],
    }),
  });
  t.after(harness.close);
  const remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  let visibilityReads = 0;
  Object.defineProperty(remote, "enabled", {
    enumerable: true,
    get: () => ++visibilityReads === 1,
  });
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remote);
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
  assert.equal(harness.homeRowCalls[0]!.options.remote, true);
  assert.deepEqual(listing.metas, []);
  assert.ok(visibilityReads >= 2, "the card was checked again after the row was built");
});

test("a Home remote tt card supplies the title hint for its stream lookup", async (t) => {
  const harness = await mount({
    homeRow: async () => ({
      status: "ok",
      hasMore: false,
      items: [{
        kind: "remote", key: "movie", title: "Provider Title", provider: "jellyfin", libraryId: REMOTE,
        libraryName: "Remote", itemId: "movie.1", itemType: "movie",
        identity: { type: "movie", id: "tt1234567" }, updatedAt: "2026-01-01",
      }],
    }),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  const manifestUrl = await issue(harness, ADULT);
  assert.deepEqual(
    (await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"))).metas.map((entry) => entry.id),
    ["tt1234567"],
  );
  await streamsOf(harness, manifestUrl, "movie", "tt1234567");
  assert.equal(harness.mediaServerCalls.matched[0]?.name, "Provider Title");
});

test("a list-title card includes its remote library only while that library is visible", async (t) => {
  const harness = await mount({
    homeRow: async () => ({
      status: "ok",
      hasMore: false,
      items: [
        {
          kind: "list-title", key: "visible", type: "movie", id: "tt1234567", name: "Visible title",
          title: "Visible list", available: [],
          remote: { provider: "jellyfin", libraryId: REMOTE, itemId: "movie.1", itemType: "movie" },
        },
        {
          kind: "list-title", key: "hidden", type: "movie", id: "tt7654321", name: "Hidden title",
          title: "Hidden list", available: [],
          remote: { provider: "jellyfin", libraryId: REMOTE_TWO, itemId: "movie.2", itemType: "movie" },
        },
      ] satisfies HomeCard[],
    }),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(
    remoteLibrary(REMOTE, CONNECTION, { type: "movie" }),
    remoteLibrary(REMOTE_TWO, CONNECTION, { type: "movie", enabled: false }),
  );
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
  assert.deepEqual(listing.metas.map((entry) => entry.id), ["tt1234567"]);
  assert.equal(listing.metas[0]!.name, "Visible title");
});

test("a list title only a media server holds leaves with one of its libraries, and without the server's address", async (t) => {
  const harness = await mount({
    homeRow: async () => ({
      status: "ok",
      hasMore: false,
      items: [
        {
          kind: "list-title", key: "withdrawn", type: "movie", id: "tt1111111", name: "Withdrawn title",
          title: "Withdrawn title", available: ["jellyfin"], remoteOrigins: [REMOTE],
        },
        {
          kind: "list-title", key: "kept", type: "movie", id: "tt2222222", name: "Kept from media.example",
          title: "Kept", available: ["jellyfin"], remoteOrigins: [REMOTE, REMOTE_TWO],
        },
      ] satisfies HomeCard[],
    }),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  const withdrawn = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  // Visible while the row is mapped, gone by the final check.
  let reads = 0;
  Object.defineProperty(withdrawn, "enabled", { get: () => ++reads <= 2, configurable: true });
  harness.remoteLibraries.push(withdrawn, remoteLibrary(REMOTE_TWO, CONNECTION, { type: "movie" }));
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
  assert.deepEqual(listing.metas.map((entry) => entry.id), ["tt2222222"]);
  assert.equal(JSON.stringify(listing).includes("media.example"), false);
});

test("a Home row rechecks the installation after the builder returns", async (t) => {
  const release = deferred();
  const entered = deferred();
  const harness = await mount({
    homeRow: async () => {
      entered.resolve();
      await release.promise;
      return { status: "ok", items: [], hasMore: false };
    },
  });
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const pending = fetch(`${harness.base}/tv-addon/${bearerOf(manifestUrl)}/catalog/movie/${homeCatalogId("favorites")}.json`);
  await entered.promise;
  await issue(harness, ADULT);
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 404);
});

test("a Home row built before an addon grant or the account's rights moved answers nothing", async (t) => {
  for (const change of ["grant", "rights"] as const) {
    const release = deferred();
    const entered = deferred();
    const harness = await mount({
      homeRow: async () => {
        entered.resolve();
        await release.promise;
        return { status: "ok", hasMore: false, items: [
          { kind: "discovery", key: "movie:sosac:1", type: "movie", id: "sosac:1", name: "Sosáč", title: "Sosáč" },
          { kind: "discovery", key: "movie:tt1", type: "movie", id: "tt1", name: "Heat", title: "Heat" },
        ] as HomeCard[] };
      },
    });
    t.after(harness.close);
    harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
    const manifestUrl = await issue(harness, ADULT);
    const pending = catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
    await entered.promise;
    if (change === "grant") harness.addons.find((entry) => entry.key === "sosac")!.allowedUsers = [];
    else {
      const adult = harness.users.find((entry) => entry.id === ADULT)!;
      adult.permissionsVersion += 1;
    }
    release.resolve();
    assert.deepEqual((await pending).metas, [], change);
  }
});

test("a Home row drops what became hidden or left Home while it was built", async (t) => {
  for (const change of ["folder", "row"] as const) {
    const release = deferred();
    const entered = deferred();
    let onHome = true;
    const harness = await mount({
      homeOrder: () => onHome ? [{ id: "favorites", kind: "builtin" }] : [],
      homeRow: async () => {
        entered.resolve();
        await release.promise;
        return { status: "ok", hasMore: false, items: [
          { kind: "favorite", key: "heat", path: `${LIBRARY}/Heat/Heat.mkv`, itemKind: "file", label: "Heat", title: { type: "movie", id: "tt1" } },
          { kind: "discovery", key: "movie:tt100", type: "movie", id: "tt100", name: "Other", title: "Other" },
        ] as HomeCard[] };
      },
    });
    t.after(harness.close);
    const manifestUrl = await issue(harness, ADULT);
    const pending = catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
    await entered.promise;
    // A folder hidden inside a library that stays visible moves no grant and no library list.
    if (change === "folder") harness.hidden.add(`${LIBRARY}/Heat/Heat.mkv`);
    else onHome = false;
    release.resolve();
    const ids = (await pending).metas.map((entry) => entry.id);
    assert.deepEqual(ids, change === "folder" ? ["tt100"] : [], change);
  }
});

test("a catalogue pinned to Home that requires a genre stays on the board and asks with the web's default", async (t) => {
  const feedId = homeCatalogRowId("required", "movie", "genre");
  const harness = await mount({
    homeOrder: [{ id: feedId, kind: "feed", title: "Required · Genre", feed: { addonKey: "required", type: "movie", catalogId: "genre" } }],
    addonCatalog: async () => [],
  });
  t.after(harness.close);
  const addon = catalogueAddon("required", "Required", [ADULT]);
  addon.manifest.catalogs = [{
    type: "movie", id: "genre", name: "Genre",
    extra: [{ name: "genre", isRequired: true, options: ["Drama", "Comedy"] }, { name: "skip" }],
  }];
  harness.addons.push(addon);
  const manifestUrl = await issue(harness, ADULT);
  const manifest = await (await fetch(manifestUrl)).json() as { catalogs: Array<{ id: string; extra: Array<{ name: string; isRequired?: boolean }> }> };
  const catalogId = addonCatalogueId("required", "genre");
  const row = manifest.catalogs[0]!;
  assert.equal(row.id, catalogId);
  assert.equal(row.extra.some((entry) => entry.isRequired), false);
  await catalogOf(harness, manifestUrl, "movie", catalogId);
  assert.equal(harness.addonCatalogCalls.at(-1)?.extra.genre, "Drama");
});

test("Discover offers paging only to catalogues that declare it", async (t) => {
  const harness = await mount({ addonCatalog: async () => [] });
  t.after(harness.close);
  const addon = catalogueAddon("flat", "Flat", [ADULT]);
  addon.manifest.catalogs = [{ type: "movie", id: "top", name: "Top", extra: [{ name: "genre", options: ["Drama"] }] }];
  harness.addons.push(addon);
  const manifestUrl = await issue(harness, ADULT);
  const manifest = await (await fetch(manifestUrl)).json() as { catalogs: Array<{ id: string; extra: Array<{ name: string }> }> };
  const catalogId = addonCatalogueId("flat", "top");
  const row = manifest.catalogs.find((entry) => entry.id === catalogId)!;
  assert.deepEqual(row.extra.map((entry) => entry.name), ["genre"]);
  const before = harness.addonCatalogCalls.length;
  assert.deepEqual((await catalogOf(harness, manifestUrl, "movie", catalogId, "skip=100")).metas, []);
  assert.equal(harness.addonCatalogCalls.length, before);
});

test("the TV catalogue mirror omits a catalogue requiring a studio extra", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const addon = catalogueAddon("studio", "Studio", [ADULT]);
  addon.manifest.catalogs = [
    { type: "movie", id: "top", name: "Top" },
    { type: "movie", id: "studio", name: "Studio", extra: [{ name: "studio", isRequired: true }] },
  ];
  harness.addons.push(addon);

  const manifestUrl = await issue(harness, ADULT);
  const manifest = await (await fetch(manifestUrl)).json() as { catalogs: Array<{ id: string }> };
  const ids = manifest.catalogs.map((catalog) => catalog.id);

  assert.equal(ids.includes(addonCatalogueId("studio", "top")), true);
  assert.equal(ids.includes(addonCatalogueId("studio", "studio")), false);
});

test("the source list waits at most its deadline for library descriptions", async (t) => {
  const harness = await mount({ localCopyFacts: () => new Promise(() => undefined) });
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const started = Date.now();
  const listing = await streamsOf(harness, manifestUrl, "movie", "tt1");
  assert.ok(Date.now() - started < 2_500, "a stalled facts read must not hold the answer");
  assert.equal(listing.streams[0]!.title, "Heat.mkv");
});

test("a library genre of all is unfiltered while any other genre is empty", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.uiLanguages.set(ADULT, "cs");
  const manifestUrl = await issue(harness, ADULT);
  const catalogId = `lib.${LIBRARY}.movie`;
  const all = await catalogOf(harness, manifestUrl, "movie", catalogId);
  const selected = await catalogOf(harness, manifestUrl, "movie", catalogId, `genre=${encodeURIComponent("Vše")}`);
  assert.deepEqual(selected, all);
  assert.deepEqual((await catalogOf(harness, manifestUrl, "movie", catalogId, `genre=${encodeURIComponent("Akční")}`)).metas, []);
});

test("a remote Home poster goes through the NAS even with secure mode off", async (t) => {
  const harness = await mount({
    homeRow: async () => ({
      status: "ok",
      hasMore: false,
      items: [{ kind: "discovery", key: "movie:tt1", type: "movie", id: "tt1", name: "Heat", title: "Heat", poster: "https://art.example/heat.jpg" }],
    }),
  });
  t.after(harness.close);
  harness.secureOff = true;
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
  assert.match(listing.metas[0]!.poster, new RegExp(`/tv-addon/art/${ADULT}/home/`));
});

test("the all-genres option of an earlier interface language still means no filter", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  harness.uiLanguages.set(ADULT, "cs");
  const manifestUrl = await issue(harness, ADULT);
  const catalogId = `lib.${LIBRARY}.movie`;
  const all = await catalogOf(harness, manifestUrl, "movie", catalogId);
  assert.ok(all.metas.length > 0);
  assert.deepEqual(await catalogOf(harness, manifestUrl, "movie", catalogId, "genre=All"), all);
});

test("a find row searches only when it has a search value", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const catalogId = `find.lib.${LIBRARY}.movie`;
  const missing = await catalogOf(harness, manifestUrl, "movie", catalogId);
  assert.deepEqual(missing.metas, []);
  const found = await catalogOf(harness, manifestUrl, "movie", catalogId, `search=${encodeURIComponent("jak nas")}`);
  assert.deepEqual(found.metas.map((entry) => entry.name), ["Jak nás vidí svět"]);
});

test("Home catalogue artwork is signed for its source and dies with the installation", async (t) => {
  const imageId = "b".repeat(32);
  const bytes = Buffer.from("home-poster");
  const harness = await mount({
    homeRow: async () => ({
      status: "ok",
      hasMore: false,
      items: [{ kind: "discovery", key: "movie:tt1", type: "movie", id: "tt1", name: "Heat", title: "Heat", poster: `/api/image/${imageId}` }],
    }),
  });
  t.after(harness.close);
  harness.imageSources.set(imageId, { url: "https://art.example/home.jpg", type: "image/jpeg", bytes });
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", homeCatalogId("favorites"));
  const poster = listing.metas[0]!.poster;
  assert.match(poster, new RegExp(`/tv-addon/art/${ADULT}/home/${imageId}/`));
  assert.equal(await (await fetch(poster)).text(), bytes.toString());

  const adult = harness.users.find((entry) => entry.id === ADULT)!;
  const wrong = `${harness.base}/tv-addon/art/${ADULT}/home/${imageId}/${artSignatureFor(adult, imageId)}`;
  assert.equal((await fetch(wrong)).status, 404);
  // An addon whose key is "home" signs its art under its own key, never as Home's.
  const asAddon = `${harness.base}/tv-addon/art/${ADULT}/home/${imageId}/${artSignatureFor(adult, imageId, "home")}`;
  assert.equal((await fetch(asAddon)).status, 404);
  await issue(harness, ADULT);
  assert.equal((await fetch(poster)).status, 404);
});

test("an addon catalogue keeps the length of its page, which the player counts to ask for the next one", async (t) => {
  const film = { id: "tt1", type: "movie", name: "Film" };
  const harness = await mount({ addonCatalog: async () => [film, { ...film, id: "tt2" }, film] });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
  const listing = await catalogOf(harness, await issue(harness, ADULT), "movie", addonCatalogueId("sosac", "popular"), "skip=20");
  assert.equal(listing.metas.length, 3);
});

test("an addon catalogue row passes its extras and returns only TV-safe metadata", async (t) => {
  const harness = await mount({
    addonCatalog: async () => [{
      id: "sosac:1",
      type: "movie",
      name: "Sosáč film",
      poster: "https://art.example/poster.jpg",
      background: "https://art.example/background.jpg",
      logo: "https://art.example/logo.png",
      description: "Description",
      cast: [{ name: "Object cast" }, "Actor"],
      links: [{ category: "private" }],
      website: "https://private.example",
      videos: [{
        id: "sosac:1:1:1",
        title: "Episode",
        season: 1,
        episode: 1,
        thumbnail: "https://art.example/episode.jpg",
        overview: "Episode overview",
        links: ["private"],
      }],
    }],
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(
    harness,
    manifestUrl,
    "movie",
    addonCatalogueId("sosac", "popular"),
    "genre=Ak%C4%8Dn%C3%AD&skip=20&search=film",
  );
  assert.equal(harness.addonCatalogCalls.length, 1);
  assert.equal(harness.addonCatalogCalls[0]!.addon.key, "sosac");
  assert.equal(harness.addonCatalogCalls[0]!.type, "movie");
  assert.equal(harness.addonCatalogCalls[0]!.id, "popular");
  assert.deepEqual(harness.addonCatalogCalls[0]!.extra, { search: "film", skip: 20, genre: "Akční" });
  const meta = listing.metas[0] as unknown as Record<string, unknown>;
  assert.match(String(meta.poster), new RegExp(`^${harness.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/tv-addon/art/${ADULT}/${Buffer.from("sosac").toString("base64url")}/[A-Za-z0-9_-]{32}/[A-Za-z0-9_-]{32}$`));
  assert.match(String(meta.background), /\/tv-addon\/art\//);
  assert.match(String(meta.logo), /\/tv-addon\/art\//);
  assert.deepEqual(meta.cast, ["Actor"]);
  assert.deepEqual(meta.videos, [{
    id: "sosac:1:1:1",
    title: "Episode",
    season: 1,
    episode: 1,
    overview: "Episode overview",
    thumbnail: (meta.videos as Array<{ thumbnail: string }>)[0]!.thumbnail,
  }]);
  for (const field of ["links", "website", "behaviorHints", "trailers", "streams"]) assert.equal(field in meta, false);
});

test("an addon catalogue page is dropped if its grant is lost while it is pending", async (t) => {
  const started = deferred();
  const release = deferred();
  const harness = await mount({
    addonCatalog: async () => {
      started.resolve();
      await release.promise;
      return [{ id: "sosac:1", type: "movie", name: "Leaked title" }];
    },
  });
  t.after(harness.close);
  const granted = catalogueAddon("sosac", "Sosáč", [ADULT]);
  harness.addons.push(granted);
  const manifestUrl = await issue(harness, ADULT);
  const path = `${harness.base}/tv-addon/${bearerOf(manifestUrl)}/catalog/movie/${addonCatalogueId("sosac", "popular")}.json`;
  const pending = fetch(path);
  await started.promise;
  granted.allowedUsers = [];
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { metas: [] });
});

test("an addon catalogue page is refused when the installation rotates while pending", async (t) => {
  const started = deferred();
  const release = deferred();
  const harness = await mount({
    addonCatalog: async () => {
      started.resolve();
      await release.promise;
      return [{ id: "sosac:1", type: "movie", name: "Old installation title" }];
    },
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const pending = fetch(`${harness.base}/tv-addon/${bearerOf(manifestUrl)}/catalog/movie/${addonCatalogueId("sosac", "popular")}.json`);
  await started.promise;
  await issue(harness, ADULT);
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 404);
});

test("addon metadata uses the account language and ignores unknown or unadvertised prefixes", async (t) => {
  const harness = await mount({
    titleMeta: async (type, id) => ({
      id,
      type,
      name: "Sosáč detail",
      background: "https://art.example/detail.jpg",
      streams: [{ url: "https://private.example" }],
    }),
  });
  t.after(harness.close);
  harness.uiLanguages.set(ADULT, "cs");
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);

  const detail = await metaOf(harness, manifestUrl, "movie", "sosac:1");
  assert.equal(detail.meta?.name, "Sosáč detail");
  assert.equal(harness.titleMetaCalls.length, 1);
  assert.equal(harness.titleMetaCalls[0]!.language, "cs");
  assert.equal(harness.titleMetaCalls[0]!.viewer.id, ADULT);
  assert.match(detail.meta!.background, /\/tv-addon\/art\//);
  assert.equal("streams" in detail.meta!, false);

  const unknown = await metaOf(harness, manifestUrl, "movie", "unknown:1");
  assert.equal(unknown.meta, null);
  assert.equal(harness.titleMetaCalls.length, 1);
});

test("signed addon artwork is cookie-free, installation-bound and rejects SVG", async (t) => {
  const harness = await mount({
    addonCatalog: async () => [{
      id: "sosac:1",
      type: "movie",
      name: "Sosáč film",
      poster: "https://art.example/poster.jpg",
    }],
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT, OTHER]));
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", addonCatalogueId("sosac", "popular"));
  const artUrl = listing.metas[0]!.poster;
  const valid = await fetch(artUrl);
  assert.equal(valid.status, 200);
  assert.equal(valid.headers.get("content-type"), "image/jpeg");
  assert.equal(valid.headers.get("cache-control"), "private, max-age=86400");
  assert.equal(await valid.text(), "image:https://art.example/poster.jpg");

  const tampered = new URL(artUrl);
  tampered.pathname = `${tampered.pathname.slice(0, -1)}${tampered.pathname.endsWith("A") ? "B" : "A"}`;
  assert.equal((await fetch(tampered)).status, 404);

  await issue(harness, OTHER);
  const otherUser = new URL(artUrl);
  const parts = otherUser.pathname.split("/");
  parts[3] = OTHER;
  otherUser.pathname = parts.join("/");
  assert.equal((await fetch(otherUser)).status, 404);

  await issue(harness, ADULT);
  assert.equal((await fetch(artUrl)).status, 404);

  const unknownId = "u".repeat(32);
  const adult = harness.users.find((entry) => entry.id === ADULT)!;
  assert.equal((await fetch(`${harness.base}/tv-addon/art/${ADULT}/c29zYWM/${unknownId}/${artSignatureFor(adult, unknownId)}`)).status, 404);

  const svgId = "s".repeat(32);
  harness.imageSources.set(svgId, { url: "https://art.example/poster.svg", type: "image/svg+xml", bytes: Buffer.from("<svg/>") });
  assert.equal((await fetch(`${harness.base}/tv-addon/art/${ADULT}/c29zYWM/${svgId}/${artSignatureFor(adult, svgId)}`)).status, 404);
});

test("a picture signed for an addon row ends when the account loses that addon", async (t) => {
  const harness = await mount({
    addonCatalog: async () => [{ id: "sosac:1", type: "movie", name: "Film", poster: "https://art.example/poster.jpg" }],
  });
  t.after(harness.close);
  const sosac = catalogueAddon("sosac", "Sosáč", [ADULT]);
  harness.addons.push(sosac);
  const manifestUrl = await issue(harness, ADULT);
  const artUrl = (await catalogOf(harness, manifestUrl, "movie", addonCatalogueId("sosac", "popular"))).metas[0]!.poster;
  assert.equal((await fetch(artUrl)).status, 200);
  sosac.allowedUsers = [];
  assert.equal((await fetch(artUrl)).status, 404, "a revoked addon's poster is no longer served");
  sosac.allowedUsers = [ADULT];
  assert.equal((await fetch(artUrl)).status, 200);
  const forged = artUrl.replace(`/${Buffer.from("sosac").toString("base64url")}/`, `/${Buffer.from("other").toString("base64url")}/`);
  assert.equal((await fetch(forged)).status, 404, "the signature names the addon");
});

test("addon metadata is voided when the account's providers change while it is read", async (t) => {
  const pending = deferred();
  const entered = deferred();
  const harness = await mount({
    titleMeta: async () => {
      entered.resolve();
      await pending.promise;
      return { id: "sosac:1", type: "movie", name: "Film", description: "from both providers" };
    },
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
  const second = catalogueAddon("sosac2", "Sosáč 2", [ADULT]);
  second.manifest.resources = ["catalog", { name: "meta", types: ["movie"], idPrefixes: ["sosac:"] }];
  harness.addons.push(second);
  const manifestUrl = await issue(harness, ADULT);
  const answer = metaOf(harness, manifestUrl, "movie", "sosac:1");
  await entered.promise;
  second.allowedUsers = [];
  pending.resolve();
  assert.equal((await answer).meta, null, "the same prefix still served by another addon does not save the answer");
});

test("addon ids match their declared prefix by startsWith, as elsewhere in the server", async (t) => {
  const harness = await mount({
    titleMeta: async (type, id) => ({ id, type, name: "Film" }),
  });
  t.after(harness.close);
  const plain = catalogueAddon("abc", "Abc", [ADULT]);
  plain.manifest.resources = ["catalog", { name: "meta", types: ["movie"], idPrefixes: ["abc"] }];
  harness.addons.push(plain);
  const manifestUrl = await issue(harness, ADULT);
  for (const id of ["abc123", "abc:123"]) {
    assert.equal((await metaOf(harness, manifestUrl, "movie", id)).meta?.id, id);
    await streamsOf(harness, manifestUrl, "movie", id);
  }
  assert.deepEqual(harness.remoteCalls.map((call) => call.id), ["abc123", "abc:123"], "both reach the stream lookup");
});

test("with the web's secure mode off a TV still receives only NAS artwork", async (t) => {
  const harness = await mount({
    addonCatalog: async () => [{ id: "sosac:1", type: "movie", name: "Film", poster: "https://art.example/poster.jpg", background: "https://art.example/back.jpg" }],
  });
  t.after(harness.close);
  harness.secureOff = true;
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const listing = await catalogOf(harness, manifestUrl, "movie", addonCatalogueId("sosac", "popular"));
  assert.equal(JSON.stringify(listing).includes("art.example"), false, JSON.stringify(listing));
  assert.match(listing.metas[0]!.poster, /\/tv-addon\/art\//);
});

test("older manifests keep their required search and their missing paging", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const legacy = catalogueAddon("old", "Old", [ADULT]);
  legacy.manifest.catalogs = [
    { type: "movie", id: "search-only", name: "Hledání", extraSupported: ["search"], extraRequired: ["search"] },
    { type: "movie", id: "top", name: "Top", extraSupported: ["genre"], genres: ["Drama"] },
    { type: "movie", id: "by-imdb", name: "By IMDb", extraSupported: ["imdb"], extraRequired: ["imdb"] },
  ];
  harness.addons.push(legacy);
  const manifest = await (await fetch(await issue(harness, ADULT))).json() as { catalogs: Array<{ id: string; extra: Array<{ name: string; isRequired?: boolean; options?: string[] }> }> };
  const row = (id: string) => manifest.catalogs.find((entry) => entry.id === addonCatalogueId("old", id));
  assert.equal(row("search-only"), undefined, "a search-only catalogue has nothing to show in Discover");
  assert.deepEqual(row("top")?.extra, [
    { name: "genre", isRequired: true, options: ["All", "Drama"] },
  ], "no paging the addon never offered");
  assert.deepEqual(manifest.catalogs.find((entry) => entry.id === `find.${addonCatalogueId("old", "search-only")}`)?.extra, [
    { name: "search", isRequired: true },
  ]);
  assert.equal(row("by-imdb"), undefined, "a row that needs an extra a TV cannot send is left out");
});

test("a meta resource without its own prefixes inherits the manifest's", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const plain = catalogueAddon("plain", "Plain", [ADULT]);
  plain.manifest.resources = ["catalog", { name: "meta", types: ["movie"] }];
  plain.manifest.idPrefixes = ["plain:"];
  harness.addons.push(plain);
  const manifest = await (await fetch(await issue(harness, ADULT))).json() as { idPrefixes: string[] };
  assert.ok(manifest.idPrefixes.includes("plain:"), JSON.stringify(manifest.idPrefixes));
});

test("a large answer travels compressed to a client that takes it", async (t) => {
  const harness = await mount({
    addonCatalog: async () => Array.from({ length: 100 }, (_, index) => ({
      id: `example:${index}`, type: "movie", name: `Film ${index}`, description: "A quiet town and an old secret. ".repeat(10),
    })),
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("example", "Example", [ADULT]));
  const bearer = bearerOf(await issue(harness, ADULT));
  const large = `${harness.base}/tv-addon/${bearer}/catalog/movie/${addonCatalogueId("example", "popular")}.json`;
  const packed = await fetch(large, { headers: { "accept-encoding": "gzip" } });
  assert.equal(packed.headers.get("content-encoding"), "gzip");
  assert.equal(packed.headers.get("vary"), "Accept-Encoding");
  assert.match(packed.headers.get("content-type") ?? "", /^application\/json/);
  const plain = await fetch(large, { headers: { "accept-encoding": "identity" } });
  assert.equal(plain.headers.get("content-encoding"), null);
  const body = await plain.text();
  assert.equal(await packed.text(), body);
  assert.ok(Number(packed.headers.get("content-length")) < body.length / 5);
  const small = await fetch(`${harness.base}/tv-addon/${bearer}/stream/movie/tt1.json`, { headers: { "accept-encoding": "gzip" } });
  assert.equal(small.headers.get("content-encoding"), null, "a short answer is not worth the work");
});

test("a source list leaves time to reach the TV before the TV gives up", async (t) => {
  let within: number | undefined;
  const harness = await mount({
    remoteStreams: async (_addons, _type, _id, _signal, withinMs) => {
      within = withinMs;
      return [];
    },
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1");
  assert.ok(within !== undefined && within <= 50_000, "Nuvio drops an addon after 60 seconds");
});

test("a stream provider switched to another role while it was asked is not listed", async (t) => {
  const pending = deferred();
  const entered = deferred();
  const harness = await mount({
    remoteStreams: async () => {
      entered.resolve();
      await pending.promise;
      return [{ url: "https://source.example/video.mp4", addonKey: "sosac", addonName: "Sosáč", title: "Film" }];
    },
  });
  t.after(harness.close);
  const sosac = catalogueAddon("sosac", "Sosáč", [ADULT]);
  harness.addons.push(sosac);
  const manifestUrl = await issue(harness, ADULT);
  const answer = streamsOf(harness, manifestUrl, "movie", "tt1");
  await entered.promise;
  sosac.role = "catalog";
  pending.resolve();
  assert.deepEqual((await answer).streams.filter((stream) => stream.name === "Sosáč"), []);
});

test("addon ids use the stream route's remote lookup like IMDb ids", async (t) => {
  const harness = await mount({
    remoteStreams: async () => [{
      url: "https://source.example/video.mp4",
      addonKey: "sosac",
      addonName: "Sosáč",
      title: "Sosáč source",
    }],
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("sosac", "Sosáč", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);

  const listing = await streamsOf(harness, manifestUrl, "movie", "sosac:1");
  assert.deepEqual(harness.remoteCalls.at(-1), { addons: ["sosac"], type: "movie", id: "sosac:1" });
  assert.deepEqual(listing.streams.map((stream) => stream.name), ["Sosáč"]);
});

test("an addon source keeps its quality line, its description and its subtitle hash", async (t) => {
  const harness = await mount({
    remoteStreams: async () => [
      {
        url: "https://source.example/new.mkv", addonKey: "debrid", addonName: "Debrid",
        name: "Debrid\n4K HDR", description: "Film.2160p.mkv\n12 GB",
        behaviorHints: { filename: "Film.2160p.mkv", videoHash: "8e245d9679d31e12" },
      },
      {
        url: "https://source.example/old.mkv", addonKey: "debrid", addonName: "Debrid",
        name: "1080p", title: "Film.1080p.mkv", description: "unused",
        behaviorHints: { videoHash: "https://source.example/hash" },
      },
      { url: "https://source.example/bare.mkv", addonKey: "debrid", addonName: "Debrid", name: "720p", title: "" },
      { url: "https://source.example/same.mkv", addonKey: "debrid", addonName: "Debrid", name: "Film", title: "Film" },
    ],
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  const { streams } = await streamsOf(harness, await issue(harness, ADULT), "movie", "tt9");
  assert.deepEqual(streams.map(({ name, title, description }) => ({ name, title, description })), [
    { name: "Debrid\n4K HDR", title: "Film.2160p.mkv\n12 GB", description: "Film.2160p.mkv\n12 GB" },
    { name: "Debrid\n1080p", title: "Film.1080p.mkv", description: "Film.1080p.mkv" },
    { name: "Debrid", title: "720p", description: "720p" },
    { name: "Debrid", title: "Film", description: "Film" },
  ]);
  assert.deepEqual(streams.map((stream) => stream.behaviorHints?.videoHash), ["8e245d9679d31e12", undefined, undefined, undefined]);
});

test("an addon source continues with the next episode under an opaque group of its own", async (t) => {
  const harness = await mount({
    remoteStreams: async (_addons, _type, id) => ["debrid", "second"].flatMap((addonKey) => [
      { url: `https://source.example/${addonKey}/${id}/4k.mkv`, addonKey, addonName: addonKey, title: "4K", behaviorHints: { bingeGroup: "private-host|4k" } },
      { url: `https://source.example/${addonKey}/${id}/hd.mkv`, addonKey, addonName: addonKey, title: "HD", behaviorHints: { bingeGroup: "private-host|hd" } },
      { url: `https://source.example/${addonKey}/${id}/none.mkv`, addonKey, addonName: addonKey, title: "None" },
    ]),
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]), addon("second", "Second", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const groups = async (id: string) => (await streamsOf(harness, manifestUrl, "series", id)).streams
    .map((stream) => stream.behaviorHints?.bingeGroup);
  const first = await groups("tt9:1:1");
  assert.deepEqual(await groups("tt9:1:2"), first);
  assert.equal(first[2], undefined, "a source that promises no continuation gets none");
  assert.equal(new Set(first.filter(Boolean)).size, 4, "two addons using one word are two groups");
  assert.equal(JSON.stringify(first).includes("private-host"), false);
});

test("a library episode continues with the next one, whatever the number of its copies", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const put = async (episode: number, names: string[]) => {
    harness.copies.set(`series:tt7:1:${episode}`, await Promise.all(names.map(async (name) => {
      const key = `${LIBRARY}/${name}`;
      await writeFile(path.join(harness.root, name), "video");
      harness.files.set(key, path.join(harness.root, name));
      return { key, libraryId: LIBRARY, size: 5, modified: "2026-01-01" };
    })));
  };
  await put(1, ["Pair.S01E01.mkv"]);
  await put(2, ["Pair.S01E02.1080p.mkv"]);
  await put(3, ["Pair.S01E03.1080p.mkv", "Pair.S01E03.2160p.mkv"]);
  await put(4, ["Pair.S01E04.2160p.mkv", "Pair.S01E04.1080p.mkv"]);
  const manifestUrl = await issue(harness, ADULT);
  const groups = async (episode: number) => new Map<string | undefined, string | undefined>((await streamsOf(harness, manifestUrl, "series", `tt7:1:${episode}`)).streams
    .map((stream) => [/(\d+p)?\.mkv$/.exec(stream.behaviorHints!.filename!)![1], stream.behaviorHints?.bingeGroup]));
  const one = await groups(1);
  assert.ok(one.get(undefined));
  assert.equal((await groups(2)).get("1080p"), one.get(undefined), "one copy each is one group");
  const three = await groups(3);
  const four = await groups(4);
  assert.equal(three.get("1080p"), one.get(undefined), "a season goes on where a second copy appears");
  assert.notEqual(three.get("1080p"), three.get("2160p"));
  assert.equal(four.get("1080p"), three.get("1080p"));
  assert.equal(four.get("2160p"), three.get("2160p"));
  const film = (await streamsOf(harness, manifestUrl, "movie", "tt1")).streams[0]!;
  assert.equal(film.behaviorHints?.bingeGroup, undefined, "a film has no next episode");
});

test("two crops of one quality on a media server continue as one", async (t) => {
  const heights: Record<string, number[]> = { "tt9:1:1": [1080, 1072, 2160], "tt9:1:2": [2076, 1040] };
  const harness = await mount({
    mediaServerMatched: async (_authority, _owner, libraryId, _type, id) => heights[id]!.map((heightPixels) =>
      publicRemoteStream(libraryId, `${id}-${heightPixels}`, {
        sourceId: `source-${id}-${heightPixels}`,
        videoFacts: { heightPixels },
      } as Partial<PublicStream>)),
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "series" }));
  const manifestUrl = await issue(harness, ADULT);
  const groups = async (id: string) => (await streamsOf(harness, manifestUrl, "series", id)).streams
    .map((stream) => stream.behaviorHints?.bingeGroup);
  const [full, cropped, better] = await groups("tt9:1:1");
  assert.ok(full);
  assert.equal(full, cropped);
  assert.notEqual(full, better);
  assert.deepEqual(await groups("tt9:1:2"), [better, full]);
});

test("addon details read the protocol's current field names", async (t) => {
  const harness = await mount({
    titleMeta: async (type, id) => ({
      id, type, name: "Show",
      behaviorHints: { defaultVideoId: "example:1:1:1", other: "dropped" },
      videos: [
        { id: "example:1:1:1", name: "Named", season: 1, number: 1, description: "Told" },
        { id: "example:1:1:2", title: "Titled", name: "ignored", season: 1, episode: 2, overview: "Seen", description: "ignored" },
      ],
    }),
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("example", "Example", [ADULT]));
  const { meta } = await metaOf(harness, await issue(harness, ADULT), "movie", "example:1") as unknown as { meta: Record<string, unknown> };
  assert.deepEqual(meta.videos, [
    { id: "example:1:1:1", title: "Named", season: 1, episode: 1, overview: "Told" },
    { id: "example:1:1:2", title: "Titled", season: 1, episode: 2, overview: "Seen" },
  ]);
  assert.deepEqual(meta.behaviorHints, { defaultVideoId: "example:1:1:1" });
});

test("addon details pass on text and the id of a video they list, and nothing else in their place", async (t) => {
  const harness = await mount({
    titleMeta: async (type, id) => ({
      id, type, name: "Show",
      behaviorHints: { defaultVideoId: "https://source.example/play?token=private" },
      videos: [{ id: "example:1:1:1", title: { url: "https://source.example/title" }, name: "Named", season: 1, number: { deep: "https://source.example/number" }, description: ["https://source.example/told"] },
        { id: "example:1:1:2", title: 24, season: "https://source.example/season", number: "2" }],
    }),
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("example", "Example", [ADULT]));
  const { meta } = await metaOf(harness, await issue(harness, ADULT), "movie", "example:1") as unknown as { meta: Record<string, unknown> };
  assert.deepEqual(meta.videos, [
    { id: "example:1:1:1", title: "Named", season: 1 },
    { id: "example:1:1:2", title: "24", episode: 2 },
  ]);
  assert.equal(JSON.stringify(meta).includes("source.example"), false);
});

test("an addon source's text never carries the addon's own address or key", async (t) => {
  const key = "k3yk3yk3yk3yk3yk3yk3yk3y";
  const harness = await mount({
    remoteStreams: async () => [{
      url: "https://cdn.example/film.mkv", addonKey: "debrid", addonName: `private-addon.example ${key}`,
      name: `private-addon.example ${key}\n4K`, description: `Film from private-addon.example\nkey ${key} pass45 secretword\nstremio 1080p`,
      behaviorHints: { filename: `Film.${key}.mkv` },
    }],
  });
  t.after(harness.close);
  harness.addons.push({ ...addon("debrid", "private-addon.example", [ADULT]), manifestUrl: `https://private-addon.example/stremio/${key}/manifest.json?quality=1080p&user=pass45&pass=secretword` });
  const { streams } = await streamsOf(harness, await issue(harness, ADULT), "movie", "tt9");
  assert.equal(streams[0]!.name, "private-addon.example [redacted]\n4K", "the host the addon goes by stays");
  assert.equal(streams[0]!.description, "Film from [redacted]\nkey [redacted] [redacted] [redacted]\nstremio 1080p");
  assert.equal(JSON.stringify(streams).includes(key), false);
});

test("addon catalogue and meta requests share one installation budget, and a title still opens when it is spent", async (t) => {
  const harness = await mount({ lookups: new AddonLookupLimiter(Date.now, 2) });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("example", "Example", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const bearer = bearerOf(manifestUrl);
  const row = addonCatalogueId("example", "popular");
  assert.equal((await fetch(`${harness.base}/tv-addon/${bearer}/catalog/movie/${row}.json`)).status, 200);
  assert.equal((await fetch(`${harness.base}/tv-addon/${bearer}/meta/movie/example:1.json`)).status, 200);
  assert.equal((await fetch(`${harness.base}/tv-addon/${bearer}/catalog/movie/${row}.json`)).status, 429);
  assert.equal((await fetch(`${harness.base}/tv-addon/${bearer}/stream/movie/example:1.json`)).status, 200);
});

test("a Home full of rows can be opened several times a minute", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const bearer = bearerOf(await issue(harness, ADULT));
  const statuses = new Set<number>();
  for (let visit = 0; visit < 6; visit += 1) {
    for (const response of await Promise.all(Array.from({ length: 40 }, () =>
      fetch(`${harness.base}/tv-addon/${bearer}/catalog/movie/lib.${LIBRARY}.movie.json`)))) {
      statuses.add(response.status);
      await response.body?.cancel();
    }
  }
  assert.deepEqual([...statuses], [200]);
});

test("catalogue search folds case and diacritics, requires every word and keeps an encoded ampersand", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const catalogId = `lib.${LIBRARY}.movie`;

  const folded = await catalogOf(harness, manifestUrl, "movie", catalogId, "search=jak%20nas");
  assert.deepEqual(folded.metas.map((meta) => meta.name), ["Jak nás vidí svět"]);
  const upper = await catalogOf(harness, manifestUrl, "movie", catalogId, "search=JAK%20N%C3%81S");
  assert.deepEqual(upper.metas.map((meta) => meta.name), ["Jak nás vidí svět"]);
  const ampersand = await catalogOf(harness, manifestUrl, "movie", catalogId, "search=Tom%20%26%20Jerry");
  assert.deepEqual(ampersand.metas.map((meta) => meta.name), ["Tom & Jerry"]);
  assert.deepEqual((await catalogOf(harness, manifestUrl, "movie", catalogId, "search=jak%20tom")).metas, []);
});

test("a role lost while the listing is read hides a nested title from that very answer", async (t) => {
  let release!: () => void;
  let gate: Promise<void> | undefined;
  const entered = deferred();
  const harness = await mount({ titlesGate: () => { if (gate) entered.resolve(); return gate ?? Promise.resolve(); } });
  t.after(harness.close);
  harness.adminOnly.add(`${LIBRARY}/Tom & Jerry`);
  const account = harness.users.find((entry) => entry.id === ADULT)!;
  account.role = "admin";
  const manifestUrl = await issue(harness, ADULT);
  const catalogId = `lib.${LIBRARY}.movie`;
  gate = new Promise<void>((resolve) => { release = resolve; });
  const pending = catalogOf(harness, manifestUrl, "movie", catalogId, "search=tom");
  await entered.promise;
  account.role = "user";
  release();
  assert.deepEqual((await pending).metas, [], "the account as it is after the walk decides");
});

test("catalogue paging uses 100-title pages, arbitrary skips and a stable sorted order", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const pagedLibrary = { ...library("lib_00000003", [ADULT]), type: "movie" as const };
  harness.libraries.push(pagedLibrary);
  for (let index = 1; index <= 205; index += 1) {
    const number = String(index).padStart(3, "0");
    harness.titles.push({
      key: `${pagedLibrary.id}/Paged ${number}`,
      libraryId: pagedLibrary.id,
      kind: "movie",
      name: `Paged ${number}`,
      label: `Paged ${number}`,
      added: "2026-01-01T00:00:00.000Z",
    });
  }
  const manifestUrl = await issue(harness, ADULT);
  const catalogId = `lib.${pagedLibrary.id}.movie`;
  const first = await catalogOf(harness, manifestUrl, "movie", catalogId);
  const second = await catalogOf(harness, manifestUrl, "movie", catalogId, "skip=100");
  const third = await catalogOf(harness, manifestUrl, "movie", catalogId, "skip=200");
  const arbitrary = await catalogOf(harness, manifestUrl, "movie", catalogId, "skip=17");
  assert.equal(first.metas.length, 100);
  assert.equal(second.metas.length, 100);
  assert.equal(third.metas.length, 5);
  assert.equal(arbitrary.metas.length, 100);
  assert.deepEqual(first.metas.map((meta) => meta.name), Array.from({ length: 100 }, (_, index) => `Paged ${String(index + 1).padStart(3, "0")}`));
  assert.deepEqual(arbitrary.metas.slice(0, 2).map((meta) => meta.name), ["Paged 018", "Paged 019"]);
  assert.deepEqual((await catalogOf(harness, manifestUrl, "movie", catalogId, "skip=205")).metas, []);
  assert.deepEqual(
    (await catalogOf(harness, manifestUrl, "movie", catalogId)).metas.map((meta) => meta.id),
    first.metas.map((meta) => meta.id),
  );
  assert.deepEqual((await catalogOf(harness, manifestUrl, "movie", catalogId, "skip=-1")).metas.slice(0, 1), first.metas.slice(0, 1));
});

test("catalogue ids expose tt, verified tmdb and opaque soff identities without a library key", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const catalog = await catalogOf(harness, await issue(harness, ADULT), "movie", `lib.${LIBRARY}.movie`);
  const byName = new Map(catalog.metas.map((meta) => [meta.name, meta]));
  assert.equal(byName.get("Heat")?.id, "tt1");
  assert.equal(byName.get("Mapped Film")?.id, "tt42");
  assert.match(byName.get("Jak nás vidí svět")?.id ?? "", /^soff:[A-Za-z0-9_-]{22}$/);
  for (const meta of catalog.metas) {
    assert.equal(JSON.stringify(meta).includes(LIBRARY), false);
    assert.equal(JSON.stringify(meta).includes(`${LIBRARY}/`), false);
    assert.equal(meta.posterShape, "poster");
    assert.match(meta.poster, /\/tv-addon\/image\/usr_00000002\/[A-Za-z0-9_-]{22}\/poster\/[A-Za-z0-9_-]{32}\.jpg$/);
  }
});

test("soff series metadata lists sorted distinct episodes and hides unknown or invisible titles", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const seriesCatalog = await catalogOf(harness, manifestUrl, "series", `lib.${LIBRARY}.series`);
  const show = seriesCatalog.metas.find((meta) => meta.name === "The Show")!;
  const files = harness.titleFiles.get(`${LIBRARY}/Show`)!;
  harness.titleFiles.set(`${LIBRARY}/Show`, [
    files[0]!,
    files[1]!,
    { ...files[0]!, modified: "2026-01-03T00:00:00.000Z" },
  ]);
  const showH = /\/image\/usr_00000002\/([A-Za-z0-9_-]{22})\/poster\//.exec(show.poster)![1]!;
  const showSoff = `soff:${showH}`;
  const meta = await metaOf(harness, manifestUrl, "series", showSoff);
  assert.deepEqual(meta.meta?.videos?.map((video) => [video.season, video.episode]), [[1, 1], [1, 2]]);
  assert.deepEqual(meta.meta?.videos?.map((video) => video.title), ["S01E01", "S01E02"]);
  assert.equal(meta.meta?.videos?.[1]?.id, `${showSoff}:1:2`);
  assert.equal(meta.meta?.videos?.[1]?.released, "2026-01-02T00:00:00.000Z");
  assert.match(meta.meta?.poster ?? "", /\/poster\//);
  assert.match(meta.meta?.background ?? "", /\/background\//);
  assert.deepEqual((await metaOf(harness, manifestUrl, "series", `soff:${"A".repeat(22)}`)).meta, null);

  const nestedCatalog = await catalogOf(harness, manifestUrl, "movie", `lib.${NESTED}.movie`);
  const secret = nestedCatalog.metas.find((meta) => meta.name === "Secret")!;
  const h = /\/image\/usr_00000002\/([A-Za-z0-9_-]{22})\/poster\//.exec(secret.poster)![1]!;
  harness.hidden.add(`${NESTED}/Secret`);
  assert.deepEqual((await metaOf(harness, manifestUrl, "movie", `soff:${h}`)).meta, null);
});

test("a season folder lost while the episodes are read leaves the series meta", async (t) => {
  let release!: () => void;
  let gate: Promise<void> | undefined;
  const entered = deferred();
  const harness = await mount({ filesGate: () => { if (gate) entered.resolve(); return gate ?? Promise.resolve(); } });
  t.after(harness.close);
  harness.adminOnly.add(`${LIBRARY}/Show.S01E02.mkv`);
  const account = harness.users.find((entry) => entry.id === ADULT)!;
  account.role = "admin";
  const manifestUrl = await issue(harness, ADULT);
  const show = (await catalogOf(harness, manifestUrl, "series", `lib.${LIBRARY}.series`)).metas
    .find((meta) => meta.name === "The Show")!;
  const showSoff = `soff:${/\/image\/usr_00000002\/([A-Za-z0-9_-]{22})\/poster\//.exec(show.poster)![1]!}`;

  gate = new Promise<void>((resolve) => { release = resolve; });
  const pending = metaOf(harness, manifestUrl, "series", showSoff);
  await entered.promise;
  account.role = "user";
  release();
  assert.deepEqual((await pending).meta?.videos?.map((video) => [video.season, video.episode]), [[1, 1]]);
});

test("soff movie and exact episode streams issue playable local tickets without remote lookups", async (t) => {
  const harness = await mount({ remoteStreams: async () => [{ url: "https://remote.example/film.mp4", addonKey: "remote" }] });
  t.after(harness.close);
  harness.addons.push(addon("remote", "Remote", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const movie = (await catalogOf(harness, manifestUrl, "movie", `lib.${LIBRARY}.movie`))
    .metas.find((meta) => meta.name === "Jak nás vidí svět")!;
  const movieStreams = await streamsOf(harness, manifestUrl, "movie", movie.id);
  assert.equal(movieStreams.streams.length, 1);
  const range = await fetch(movieStreams.streams[0]!.url, { headers: { range: "bytes=0-3" } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "alte");

  const show = (await catalogOf(harness, manifestUrl, "series", `lib.${LIBRARY}.series`))
    .metas.find((meta) => meta.name === "The Show")!;
  const showH = /\/image\/usr_00000002\/([A-Za-z0-9_-]{22})\/poster\//.exec(show.poster)![1]!;
  const episodeStreams = await streamsOf(harness, manifestUrl, "series", `soff:${showH}:1:2`);
  assert.equal(episodeStreams.streams.length, 1);
  assert.equal(await (await fetch(episodeStreams.streams[0]!.url)).text(), "episode-data");
  assert.deepEqual(harness.remoteCalls, []);

  const otherManifest = await issue(harness, OTHER);
  const nested = (await catalogOf(harness, otherManifest, "movie", `lib.${NESTED}.movie`))
    .metas.find((meta) => meta.name === "Secret")!;
  const h = /\/image\/usr_00000004\/([A-Za-z0-9_-]{22})\/poster\//.exec(nested.poster)![1]!;
  const childManifest = await issue(harness, ADMIN, CHILD);
  assert.deepEqual((await streamsOf(harness, childManifest, "movie", `soff:${h}`)).streams, []);
});

test("a soff movie describes its resolution, media facts and languages from the file", async (t) => {
  let asked: AddonLocalCopy[] = [];
  const info: MediaInfo = {
    container: "matroska",
    video: { codec: "hevc", width: 3_840, height: 2_160, transfer: "smpte2084" },
    audio: { codec: "eac3", channels: 6 },
    audioTracks: [
      { index: 0, codec: "eac3", language: "cs", channels: 6 },
      { index: 1, codec: "eac3", language: "en", channels: 6 },
    ],
    subtitleTracks: [],
  };
  const harness = await mount({
    localCopyFacts: async (copies) => {
      asked = copies;
      return new Map([[copies[0]!.key, { info, subtitleSidecars: ["cs"] }]]);
    },
  });
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const movie = (await catalogOf(harness, manifestUrl, "movie", `lib.${LIBRARY}.movie`))
    .metas.find((meta) => meta.name === "Jak nás vidí svět")!;

  const stream = (await streamsOf(harness, manifestUrl, "movie", movie.id)).streams[0]!;
  assert.equal(stream.name, "Stremio Offline\n2160p");
  const lines = [
    "Jak.nas.vidi.svet.mkv",
    "0 MB · HEVC · HDR · E-AC-3 5.1",
    "CS, EN · Subtitles: CS",
  ];
  assert.equal(stream.title, lines.join("\n"));
  assert.equal(stream.description, lines.join("\n"));
  assert.deepEqual(asked, [{
    key: `${LIBRARY}/Jak nas vidi svet/Jak.nas.vidi.svet.mkv`,
    libraryId: LIBRARY,
    size: 9,
    modified: "2026-01-04T00:00:00.000Z",
  }]);
});

test("a local copy without facts keeps the original name and title", async (t) => {
  const harness = await mount({ localCopyFacts: async () => new Map() });
  t.after(harness.close);
  const listing = await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1");
  assert.equal(listing.streams[0]!.name, "Stremio Offline");
  assert.equal(listing.streams[0]!.title, "Heat.mkv");
  assert.equal(listing.streams[0]!.description, "Heat.mkv");
});

test("a failed facts read still lists the local stream", async (t) => {
  const harness = await mount({
    localCopyFacts: async () => {
      throw new Error("facts unavailable");
    },
  });
  t.after(harness.close);
  const listing = await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1");
  assert.equal(listing.streams.length, 1);
  assert.equal(listing.streams[0]!.name, "Stremio Offline");
  assert.equal(listing.streams[0]!.title, "Heat.mkv");
  assert.equal(listing.streams[0]!.description, "Heat.mkv");
});

test("signed title artwork survives review only while its installation and visibility are live", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const adultManifest = await issue(harness, ADULT);
  const heat = (await catalogOf(harness, adultManifest, "movie", `lib.${LIBRARY}.movie`))
    .metas.find((meta) => meta.name === "Heat")!;
  const valid = await fetch(heat.poster);
  assert.equal(valid.status, 200);
  assert.deepEqual(Buffer.from(await valid.arrayBuffer()), POSTER_BYTES);
  assert.equal(valid.headers.get("cache-control"), "private, max-age=86400");
  assert.equal(valid.headers.get("access-control-allow-origin"), "*");

  const tampered = heat.poster.replace(/([A-Za-z0-9_-])\.jpg$/, (_match, character: string) =>
    `${character === "A" ? "B" : "A"}.jpg`);
  assert.equal((await fetch(tampered)).status, 404);

  const otherManifest = await issue(harness, OTHER);
  const otherHeat = (await catalogOf(harness, otherManifest, "movie", `lib.${LIBRARY}.movie`))
    .metas.find((meta) => meta.name === "Heat")!;
  const borrowed = otherHeat.poster.replace("/image/usr_00000004/", "/image/usr_00000002/");
  assert.equal((await fetch(borrowed)).status, 404);

  const secret = (await catalogOf(harness, adultManifest, "movie", `lib.${NESTED}.movie`))
    .metas.find((meta) => meta.name === "Secret")!;
  harness.hidden.add(`${NESTED}/Secret`);
  assert.equal((await fetch(secret.poster)).status, 404);

  await issue(harness, ADULT);
  assert.equal((await fetch(heat.poster)).status, 404);
});

test("movie and exact episode play with HEAD, Range and bytes */size on 416", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const movie = await streamsOf(harness, manifestUrl, "movie", "tt1");
  const episode = await streamsOf(harness, manifestUrl, "series", "tt2:1:2");
  assert.equal(movie.streams.length, 1);
  assert.equal(episode.streams.length, 1);
  assert.equal((await streamsOf(harness, manifestUrl, "series", "tt2:1:3")).streams.length, 0);
  assert.equal((await streamsOf(harness, manifestUrl, "movie", "tt2")).streams.length, 0);

  const head = await fetch(movie.streams[0]!.url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(MOVIE_BYTES.length));
  assert.equal(await head.text(), "");
  const range = await fetch(movie.streams[0]!.url, { headers: { range: "bytes=2-5" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), `bytes 2-5/${MOVIE_BYTES.length}`);
  assert.equal(await range.text(), "2345");
  const refused = await fetch(movie.streams[0]!.url, { headers: { range: `bytes=${MOVIE_BYTES.length + 1}-` } });
  assert.equal(refused.status, 416);
  assert.equal(refused.headers.get("content-range"), `bytes */${MOVIE_BYTES.length}`);
  assert.equal(await (await fetch(episode.streams[0]!.url)).text(), "episode-data");
  assert.equal(harness.viewers.includes(undefined), false, "libraryTarget always receives the live viewer");
});

test("all currently accessible copies are returned with safe distinct names and actual sizes", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  harness.hidden.add(`${NESTED}/Secret.mkv`);
  const streams = await streamsOf(harness, manifestUrl, "movie", "tt4");
  assert.equal(streams.streams.length, 2, "the inaccessible nested copy is omitted");
  assert.deepEqual(streams.streams.map((stream) => stream.behaviorHints?.filename).sort(), ["Heat.1080p.mkv", "Heat.mkv"]);
  assert.deepEqual(streams.streams.map((stream) => stream.behaviorHints?.videoSize).sort((a, b) => a! - b!), [9, MOVIE_BYTES.length]);
  for (const stream of streams.streams) {
    assert.equal(stream.url.includes(bearerOf(manifestUrl)), false);
    assert.equal(JSON.stringify(stream).includes("/Heat"), false, "only the basename is returned");
    assert.equal(stream.behaviorHints?.notWebReady, true, "HTTP MKV playback is not web-ready");
  }
});

test("the list omits earlier copies whose access changed during the final lookup", async (t) => {
  const harness = await mount({ onResolveFile: (key) => {
    if (key === `${NESTED}/Secret.mkv`) harness.libraries[0]!.enabled = false;
  } });
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const listing = await streamsOf(harness, manifestUrl, "movie", "tt4");
  assert.deepEqual(listing.streams.map((stream) => stream.behaviorHints?.filename), ["Secret.mkv"]);
});

test("https MP4 streams omit notWebReady while HTTP or non-MP4 streams set it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const previous = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = "https://tv.example.test/stremio";
  t.after(() => {
    if (previous === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = previous;
  });
  const manifestUrl = await issue(harness, ADULT);
  assert.match(manifestUrl, /^https:\/\/tv\.example\.test\/stremio\/tv-addon\//);
  const mp4 = await streamsOf(harness, manifestUrl, "movie", "tt5");
  assert.equal(mp4.streams[0]!.behaviorHints?.notWebReady, undefined);

  delete process.env.PUBLIC_URL;
  const httpManifest = await issue(harness, ADULT);
  const httpMp4 = await streamsOf(harness, httpManifest, "movie", "tt5");
  assert.equal(httpMp4.streams[0]!.behaviorHints?.notWebReady, true, "HTTP playback is not web-ready");
  const mkv = await streamsOf(harness, httpManifest, "movie", "tt1");
  assert.equal(mkv.streams[0]!.behaviorHints?.notWebReady, true, "non-MP4 playback is not web-ready");
});

test("rotation, removal, tampering, expiry and account gates fail closed", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const firstManifest = await issue(harness, ADULT);
  const first = (await streamsOf(harness, firstManifest, "movie", "tt1")).streams[0]!;
  const firstSid = addonInstallationSid(harness.users.find((entry) => entry.id === ADULT)!)!;
  const otherManifest = await issue(harness, OTHER);
  const other = (await streamsOf(harness, otherManifest, "movie", "tt1")).streams[0]!;
  assert.equal((await fetch(other.url)).status, 200);

  const tampered = first.url.replace(/[^/]$/, (character) => character === "A" ? "B" : "A");
  assert.equal((await fetch(tampered)).status, 404);
  const rotated = await issue(harness, ADULT);
  assert.equal((await fetch(firstManifest)).status, 404);
  assert.equal((await fetch(first.url)).status, 404);
  assert.equal((await fetch(other.url)).status, 200, "another installation is untouched");
  assert.ok(harness.stoppedSessions.includes(firstSid));

  const current = (await streamsOf(harness, rotated, "movie", "tt1")).streams[0]!;
  assert.equal((await manager(harness, ADULT, undefined, { method: "DELETE", body: {} })).status, 200);
  assert.equal((await fetch(current.url)).status, 404);
  assert.equal((await manager(harness, OTHER, undefined, { method: "DELETE", body: {} })).status, 200);
  assert.equal((await fetch(other.url)).status, 404);

  const expiringManifest = await issue(harness, OTHER);
  const expiring = (await streamsOf(harness, expiringManifest, "movie", "tt1")).streams[0]!;
  const clock = harness.tickets as unknown as { now: () => number };
  const before = clock.now();
  clock.now = () => before + 13 * 60 * 60_000;
  assert.equal((await fetch(expiring.url)).status, 404, "expiry wins even when the file is unchanged");
});

test("media reads re-evaluate disabled, password, secret, revocation and MFA state without a bearer", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const ticket = (await streamsOf(harness, manifestUrl, "movie", "tt1")).streams[0]!.url;
  const account = harness.users.find((entry) => entry.id === ADULT)!;

  account.disabled = true;
  assert.equal((await fetch(ticket)).status, 404);
  account.disabled = false;
  account.mustChangePassword = true;
  assert.equal((await fetch(ticket)).status, 404);
  account.mustChangePassword = false;
  account.secret = "changed-secret";
  assert.equal((await fetch(ticket)).status, 404);
  account.secret = `${ADULT}-secret`;
  account.addonInstallationDigest = "b".repeat(64);
  assert.equal((await fetch(ticket)).status, 404);
});

test("invisible, nested and missing copies return no stream", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  harness.libraries[1]!.visibleTo = [];
  assert.equal((await streamsOf(harness, manifestUrl, "movie", "tt4")).streams.length, 2);
  harness.libraries[1]!.visibleTo = [ADULT];
  harness.hidden.add(`${LIBRARY}/Heat.1080p.mkv`);
  harness.hidden.add(`${NESTED}/Secret.mkv`);
  assert.equal((await streamsOf(harness, manifestUrl, "movie", "tt4")).streams.length, 1);
  harness.files.delete(`${LIBRARY}/Heat.mkv`);
  assert.equal((await streamsOf(harness, manifestUrl, "movie", "tt4")).streams.length, 0);
});

test("local streams list adjacent subtitles and serve them as UTF-8 WebVTT", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await clearCompetingHeatVideos(harness);
  const czechText = Buffer.from([
    0x50, 0xf8, 0xed, 0x6c, 0x69, 0x9a, 0x20, 0x9e, 0x6c, 0x75,
    0x9d, 0x6f, 0x75, 0xe8, 0x6b, 0xfd, 0x20, 0x6b, 0xf9, 0xf2,
  ]);
  await writeHeatSidecar(
    harness,
    "Heat.cs.srt",
    Buffer.concat([
      Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n"),
      czechText,
      Buffer.from("\n"),
    ]),
  );
  await writeHeatSidecar(
    harness,
    "Heat.en.vtt",
    "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nEnglish\n",
  );

  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;
  assert.deepEqual(stream.subtitles?.map((subtitle) => subtitle.lang).sort(), ["cze", "eng"]);

  const response = await fetch(stream.subtitles!.find((subtitle) => subtitle.lang === "cze")!.url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/vtt; charset=utf-8");
  const body = await response.text();
  assert.ok(body.startsWith("WEBVTT"));
  assert.ok(body.includes("Příliš žluťoučký kůň"));
  assert.ok(body.includes("00:00:01.000"));
});

test("a subtitle without a language uses the account label and exposes no file name", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await clearCompetingHeatVideos(harness);
  await writeHeatSidecar(harness, "Heat.srt", "1\n00:00:01,000 --> 00:00:02,000\nSubtitle\n");
  harness.uiLanguages.set(ADULT, "cs");

  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;
  assert.equal(stream.subtitles?.[0]?.lang, uiText("player.subtitles", "cs"));
  assert.equal(JSON.stringify(stream.subtitles).includes("Heat"), false);
});

test("a local stream without adjacent subtitles has no subtitles field", async (t) => {
  const harness = await mount();
  t.after(harness.close);

  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;
  assert.equal("subtitles" in stream, false);
});

test("a subtitle URL stops working when its library is withdrawn after listing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await clearCompetingHeatVideos(harness);
  await writeHeatSidecar(harness, "Heat.en.vtt", "WEBVTT\n\nEnglish\n");
  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;
  const subtitleUrl = stream.subtitles![0]!.url;
  assert.equal((await fetch(subtitleUrl)).status, 200);

  harness.libraries.find((library) => library.id === LIBRARY)!.visibleTo = [CHILD, OTHER];
  assert.equal((await fetch(subtitleUrl)).status, 404);
});

test("only subtitle tickets with a .vtt suffix can be served as subtitles", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await Promise.all([
    rm(path.join(harness.root, "Heat.mkv")),
    rm(path.join(harness.root, "Heat.1080p.mkv")),
  ]);
  await writeHeatSidecar(harness, "Heat.en.vtt", "WEBVTT\n\nEnglish\n");
  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt5")).streams[0]!;
  const subtitle = stream.subtitles![0]!;
  const subtitleId = subtitle.url.slice(subtitle.url.lastIndexOf("/") + 1, -4);
  const videoId = stream.url.slice(stream.url.lastIndexOf("/") + 1);

  assert.equal((await fetch(subtitle.url.slice(0, -4))).status, 404);
  assert.equal((await fetch(`${harness.base}/tv-addon/subtitle/${videoId}.vtt`)).status, 404);
  assert.equal((await fetch(`${harness.base}/tv-addon/media/${subtitleId}`)).status, 404);
});

test("a subtitle larger than two MiB is neither listed nor served", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await clearCompetingHeatVideos(harness);
  await writeHeatSidecar(harness, "Heat.cs.srt", Buffer.alloc(2 * 1024 * 1024 + 1));
  await writeHeatSidecar(harness, "Heat.en.srt", "1\n00:00:01,000 --> 00:00:02,000\nx\n");
  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;

  assert.equal(stream.subtitles?.length, 1);
  await writeHeatSidecar(harness, "Heat.en.srt", Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.equal((await fetch(stream.subtitles![0]!.url)).status, 404);
});

test("a stream lists at most ten subtitle files", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await clearCompetingHeatVideos(harness);
  for (const code of ["cs", "en", "de", "pl", "hu", "fr", "es", "it", "ru", "uk", "ja"]) {
    await writeHeatSidecar(harness, `Heat.${code}.srt`, "1\n00:00:01,000 --> 00:00:02,000\nx\n");
  }
  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;
  assert.equal(stream.subtitles?.length, 10);
});

test("a subtitle file swapped for a link after the listing is not followed", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await clearCompetingHeatVideos(harness);
  await writeHeatSidecar(harness, "Heat.en.vtt", "WEBVTT\n\nEnglish\n");
  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;
  const outside = await mkdtemp(path.join(tmpdir(), "tv-addon-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, "private.vtt"), "WEBVTT\n\nPRIVATE\n");
  await rm(path.join(harness.root, "Heat.en.vtt"));
  await symlink(path.join(outside, "private.vtt"), path.join(harness.root, "Heat.en.vtt"));

  const response = await fetch(stream.subtitles![0]!.url);
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("PRIVATE"), false);
});

test("rotation stops the installation's outstanding response and leaves another account alone", async (t) => {
  const harness = await mount({ stallMedia: true });
  t.after(harness.close);
  const one = await issue(harness, ADULT);
  const two = await issue(harness, OTHER);
  const oneStream = (await streamsOf(harness, one, "movie", "tt1")).streams[0]!;
  const twoStream = (await streamsOf(harness, two, "movie", "tt1")).streams[0]!;
  const oneResponse = await fetch(oneStream.url);
  const twoResponse = await fetch(twoStream.url);
  assert.equal(oneResponse.status, 200);
  assert.equal(twoResponse.status, 200);
  assert.equal(harness.active.size, 2);
  const oldSid = addonInstallationSid(harness.users.find((entry) => entry.id === ADULT)!)!;
  await issue(harness, ADULT);
  assert.ok(harness.destroyed.includes(oldSid));
  assert.equal(harness.destroyed.some((sid) => sid.startsWith("addon-") && sid !== oldSid), false);
  await oneResponse.body?.cancel().catch(() => undefined);
  await twoResponse.body?.cancel().catch(() => undefined);
});

test("the digest never escapes and unknown public paths cannot reach the SPA fallback", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const digest = harness.users.find((entry) => entry.id === ADULT)!.addonInstallationDigest!;
  assert.equal(JSON.stringify(await (await manager(harness, ADULT)).json()).includes(digest), false);
  assert.equal((await fetch(`${harness.base}/tv-addon/not-a-bearer/manifest.json`)).status, 404);
  const unknown = await fetch(`${harness.base}/tv-addon/${bearerOf(manifestUrl)}/subtitles/movie/tt1.json`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "Not found." });
});

test("local copies come first and remote sources follow the account's addon order", async (t) => {
  const harness = await mount({
    remoteStreams: async (addons) => addons.map((entry) => ({
      url: `https://${entry.key}.example/video.mkv`,
      addonKey: entry.key,
      addonName: entry.manifest.name,
      title: `${entry.manifest.name} source`,
      behaviorHints: { filename: `${entry.key}.mkv`, videoSize: 42 },
    })),
  });
  t.after(harness.close);
  harness.addons.push(
    addon("beta", "Beta", [ADULT]),
    addon("alpha", "Alpha", [ADULT]),
  );
  harness.addonOrder.set(ADULT, ["alpha", "beta"]);
  const manifestUrl = await issue(harness, ADULT);

  const listing = await streamsOf(harness, manifestUrl, "movie", "tt1");
  assert.deepEqual(listing.streams.map((stream) => stream.name), ["Stremio Offline", "Alpha", "Beta"]);
  assert.deepEqual(harness.remoteCalls.at(-1)?.addons, ["alpha", "beta"]);
  const again = await streamsOf(harness, manifestUrl, "movie", "tt1");
  assert.equal(again.streams[1]!.url, listing.streams[1]!.url, "the same remote source reuses its ticket");
});

test("a child needs Catalogue browsing and sees only addons granted to the child", async (t) => {
  const asked: string[][] = [];
  const harness = await mount({
    remoteStreams: async (addons) => {
      asked.push(addons.map((entry) => entry.key));
      return addons.map((entry) => ({
        url: `https://${entry.key}.example/${entry.key}.mp4`,
        addonKey: entry.key,
        addonName: entry.manifest.name,
      }));
    },
  });
  t.after(harness.close);
  const child = harness.users.find((entry) => entry.id === CHILD)!;
  child.catalogue = false;
  harness.addons.push(
    addon("child-addon", "Child addon", [CHILD]),
    addon("adult-addon", "Adult addon", [ADULT]),
  );

  const withoutBrowsing = await issue(harness, ADMIN, CHILD);
  const localOnly = await streamsOf(harness, withoutBrowsing, "movie", "tt1");
  assert.deepEqual(localOnly.streams.map((stream) => stream.name), ["Stremio Offline"]);
  assert.deepEqual(asked, []);

  child.catalogue = true;
  const withBrowsing = await issue(harness, ADMIN, CHILD);
  const granted = await streamsOf(harness, withBrowsing, "movie", "tt1");
  assert.deepEqual(granted.streams.map((stream) => stream.name), ["Stremio Offline", "Child addon"]);
  assert.deepEqual(asked, [["child-addon"]]);
});

test("the private TV addon installed back into the server is never mirrored or asked", async (t) => {
  const harness = await mount({
    remoteStreams: async (addons) => addons.map((entry) => ({
      url: `https://${entry.key}.example/video.mp4`,
      addonKey: entry.key,
      addonName: entry.manifest.name,
    })),
  });
  t.after(harness.close);
  harness.addons.push(
    addon("public", "Public", [ADULT]),
    addon("loop", "Loop", [ADULT], "https://offline.example/tv-addon/usr_00000002.abc/manifest.json"),
    catalogueAddon("upper", "Upper", [ADULT], { manifestUrl: "https://nas.example/TV-Addon/x/manifest.json" }),
    catalogueAddon("encoded", "Encoded", [ADULT], { manifestUrl: "https://nas.example/%74v-addon/x/manifest.json" }),
  );

  const manifestUrl = await issue(harness, ADULT);
  const manifest = await (await fetch(manifestUrl)).json() as { catalogs: Array<{ id: string }> };
  assert.equal(manifest.catalogs.some((entry) => entry.id === addonCatalogueId("upper", "popular")), false);
  assert.equal(manifest.catalogs.some((entry) => entry.id === addonCatalogueId("encoded", "popular")), false);

  const listing = await streamsOf(harness, manifestUrl, "movie", "tt1");
  assert.deepEqual(harness.remoteCalls.at(-1)?.addons, ["public"]);
  assert.deepEqual(listing.streams.map((stream) => stream.name), ["Stremio Offline", "Public"]);
});

test("a remote ticket bounds every field retained for playback", async (t) => {
  const description = "d".repeat(5_000);
  const harness = await mount({
    remoteStreams: async () => [{
      url: "https://debrid.example/video.mp4",
      addonKey: "debrid",
      addonName: "Debrid",
      name: "Debrid",
      title: "Film",
      description,
      unbounded: "x".repeat(1_000_000),
      behaviorHints: {
        filename: "Film.mp4",
        notWebReady: true,
        proxyHeaders: {
          request: { authorization: "Bearer request" },
          response: { "x-response": "response" },
        },
      },
    }],
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  const remote = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[1]!;

  assert.equal((await fetch(remote.url, { redirect: "manual" })).status, 302);
  const stream = harness.mediaStreams.at(-1)!.stream;
  assert.equal("unbounded" in stream, false);
  assert.equal(stream.description?.length, 2_000);
  assert.equal(stream.behaviorHints?.notWebReady, true);
  assert.equal(stream.url, "https://debrid.example/video.mp4");
  assert.equal(stream.addonKey, "debrid");
  assert.deepEqual(stream.behaviorHints?.proxyHeaders, {
    request: { authorization: "Bearer request" },
    response: { "x-response": "response" },
  });
});

test("a remote source too large to keep whole is left out, never shortened", async (t) => {
  const longUrl = `https://debrid.example/${"a".repeat(2_100)}.mp4`;
  const harness = await mount({
    remoteStreams: async () => [
      { url: longUrl, addonKey: "debrid", addonName: "Debrid", name: "Long", title: "Long" },
      { url: `https://debrid.example/${"b".repeat(9_000)}.mp4`, addonKey: "debrid", addonName: "Debrid", name: "Huge", title: "Huge" },
      {
        url: "https://debrid.example/header.mp4", addonKey: "debrid", addonName: "Debrid", name: "Header", title: "Header",
        behaviorHints: { proxyHeaders: { request: { authorization: "x".repeat(5_000) } } },
      },
    ],
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  const streams = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams;
  assert.deepEqual(streams.slice(1).map((stream) => stream.title), ["Long"]);
  assert.equal((await fetch(streams[1]!.url, { redirect: "manual" })).status, 302);
  assert.equal(harness.mediaStreams.at(-1)!.stream.url, longUrl);
});

test("management reports an installation inactive after its secret rotates", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  await issue(harness, ADULT);
  const account = harness.users.find((entry) => entry.id === ADULT)!;
  assert.deepEqual(await (await manager(harness, ADULT)).json(), { active: true });

  account.secret = "rotated";
  assert.deepEqual(await (await manager(harness, ADULT)).json(), { active: false });

  delete account.addonInstallationSecretTag;
  assert.deepEqual(await (await manager(harness, ADULT)).json(), { active: true });
});

test("remote stream JSON contains no upstream address, headers or torrent identity", async (t) => {
  const infoHash = "a".repeat(40);
  const harness = await mount({
    remoteStreams: async () => [
      {
        url: "https://upstream.example/private/play?token=upstream-secret",
        externalUrl: "https://external.example/private",
        infoHash,
        sources: ["tracker-secret"],
        addonKey: "debrid",
        addonName: "Debrid",
        title: "Debrid source",
        behaviorHints: {
          filename: "Film.mkv",
          videoSize: 123,
          proxyHeaders: { request: { authorization: "Bearer header-secret" } },
        },
      },
      {
        url: "https://user:password@upstream.example/private.mp4",
        addonKey: "debrid",
        addonName: "Debrid",
      },
      { infoHash, addonKey: "debrid" },
    ],
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));

  const listing = await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1");
  assert.equal(listing.streams.length, 2, "the local copy and one valid remote source remain");
  const body = JSON.stringify(listing);
  for (const secret of ["upstream.example", "upstream-secret", "header-secret", infoHash, "tracker-secret", "external.example"]) {
    assert.equal(body.includes(secret), false, `${secret} must not reach the TV`);
  }
  for (const field of ["proxyHeaders", "infoHash", "externalUrl", "sources"]) {
    assert.equal(body.includes(`"${field}"`), false);
  }
});

test("an addon ungranted while its streams are pending contributes nothing", async (t) => {
  const started = deferred();
  const release = deferred();
  const harness = await mount({
    remoteStreams: async () => {
      started.resolve();
      await release.promise;
      return [{ url: "https://debrid.example/video.mp4", addonKey: "debrid", addonName: "Debrid" }];
    },
  });
  t.after(harness.close);
  const granted = addon("debrid", "Debrid", [ADULT]);
  harness.addons.push(granted);
  const manifestUrl = await issue(harness, ADULT);

  const pending = streamsOf(harness, manifestUrl, "movie", "tt1");
  await started.promise;
  granted.allowedUsers = [];
  release.resolve();
  const listing = await pending;
  assert.deepEqual(listing.streams.map((stream) => stream.name), ["Stremio Offline"]);
});

test("opening a remote ticket redirects through a reusable resource and replaces a stale one", async (t) => {
  const harness = await mount({
    remoteStreams: async () => [{
      url: "https://debrid.example/video.mp4",
      addonKey: "debrid",
      addonName: "Debrid",
      behaviorHints: { filename: "Film.mp4" },
    }],
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const remote = (await streamsOf(harness, manifestUrl, "movie", "tt1")).streams[1]!;
  assert.equal(harness.mediaStreams.length, 0, "listing creates no media resource");
  assert.equal(harness.grants.length, 0, "listing creates no playback grant");

  const first = await fetch(remote.url, { redirect: "manual" });
  assert.equal(first.status, 302);
  assert.match(first.headers.get("cache-control") ?? "", /private/);
  assert.match(first.headers.get("cache-control") ?? "", /no-store/);
  assert.equal(first.headers.get("location"), `${harness.base}/api/media/media_1?airplay=token-addon-media_1`);
  assert.equal(harness.mediaStreams.length, 1);
  const sid = addonInstallationSid(harness.users.find((entry) => entry.id === ADULT)!)!;
  assert.equal(harness.mediaStreams[0]!.owner.userId, ADULT);
  assert.equal(harness.mediaStreams[0]!.owner.sid, sid);

  const second = await fetch(remote.url, { redirect: "manual" });
  assert.equal(second.status, 302);
  assert.equal(second.headers.get("location"), first.headers.get("location"));
  assert.equal(harness.mediaStreams.length, 1, "the ticket reuses its live resource");
  assert.equal(harness.grants.at(-1)?.playbackId, "addon-media_1");

  harness.validResources.delete("media_1");
  const third = await fetch(remote.url, { redirect: "manual" });
  assert.equal(third.status, 302);
  assert.equal(third.headers.get("location"), `${harness.base}/api/media/media_2?airplay=token-addon-media_2`);
  assert.equal(harness.mediaStreams.length, 2, "an expired resource is replaced");
});

test("an ungranted addon or rotated installation cannot open a remote ticket", async (t) => {
  const ungranted = await mount({
    remoteStreams: async () => [{ url: "https://debrid.example/video.mp4", addonKey: "debrid", addonName: "Debrid" }],
  });
  t.after(ungranted.close);
  const ungrantedAddon = addon("debrid", "Debrid", [ADULT]);
  ungranted.addons.push(ungrantedAddon);
  const firstManifest = await issue(ungranted, ADULT);
  const firstRemote = (await streamsOf(ungranted, firstManifest, "movie", "tt1")).streams[1]!;
  ungrantedAddon.allowedUsers = [];
  assert.equal((await fetch(firstRemote.url)).status, 404);
  assert.equal(ungranted.mediaStreams.length, 0);

  const rotated = await mount({
    remoteStreams: async () => [{ url: "https://debrid.example/video.mp4", addonKey: "debrid", addonName: "Debrid" }],
  });
  t.after(rotated.close);
  rotated.addons.push(addon("debrid", "Debrid", [ADULT]));
  const oldManifest = await issue(rotated, ADULT);
  const oldRemote = (await streamsOf(rotated, oldManifest, "movie", "tt1")).streams[1]!;
  await issue(rotated, ADULT);
  assert.equal((await fetch(oldRemote.url)).status, 404);
  assert.equal(rotated.mediaStreams.length, 0);
});

test("a repeated lookup reuses a fresh ticket and one installation cannot evict another's", () => {
  let now = 1_000;
  const tickets = new AddonMediaTickets(() => now, 10, 12 * 60 * 60_000, 2);
  const owner = (sid: string): ResourceOwner => ({ userId: ADULT, sid, expiresAt: now + 12 * 60 * 60_000 });
  const file = (sid: string, key: string) => ({ kind: "local" as const, owner: owner(sid), libraryId: LIBRARY, key, scope: "movie" as const });

  const first = tickets.issue(file("addon-a", "lib_00000001:a.mp4"))!.id;
  assert.equal(tickets.issue(file("addon-a", "lib_00000001:a.mp4"))!.id, first, "the same file reuses its ticket");
  now += 7 * 60 * 60_000;
  const renewed = tickets.issue(file("addon-a", "lib_00000001:a.mp4"))!.id;
  assert.notEqual(renewed, first, "a ticket past half its lifetime is renewed");
  assert.ok(tickets.get(first), "the earlier ticket keeps serving an open player until it expires");

  const foreign = tickets.issue(file("addon-b", "lib_00000001:a.mp4"))!.id;
  for (let index = 0; index < 5; index += 1) tickets.issue(file("addon-a", `lib_00000001:${index}.mp4`));
  assert.ok(tickets.get(foreign), "another installation's ticket survives a flood");
  tickets.revokeInstallation("addon-a");
  assert.ok(tickets.get(foreign));
  assert.equal(tickets.get(renewed), undefined);
});

const cutOff = async (response: Response) => {
  const reader = response.body!.getReader();
  for (;;) {
    const read = await reader.read().catch(() => undefined);
    if (!read) return true;
    if (read.done) return false;
  }
};

test("a playing transfer stops once a folder is hidden or two-factor setup becomes mandatory", async (t) => {
  const harness = await mount({ stallMedia: true, transferCheckMs: 10 });
  t.after(harness.close);
  const adult = await issue(harness, ADULT);
  const admin = await issue(harness, ADMIN);
  const adultStream = (await streamsOf(harness, adult, "movie", "tt1")).streams[0]!;
  const adminStream = (await streamsOf(harness, admin, "movie", "tt5")).streams[0]!;
  const adultResponse = await fetch(adultStream.url);
  const adminResponse = await fetch(adminStream.url);
  assert.equal(harness.active.size, 2);

  harness.hidden.add(`${LIBRARY}/Heat.mkv`);
  assert.equal(await cutOff(adultResponse), true);
  const stillReadable = await fetch(adminStream.url);
  assert.equal(stillReadable.status, 200, "the administrator's file is untouched");
  await stillReadable.body?.cancel().catch(() => undefined);

  harness.settings.requireAdminTwoFactor = true;
  assert.equal(await cutOff(adminResponse), true);
});

test("stream lookups are limited per installation and another installation is unaffected", async (t) => {
  const harness = await mount({ sourceLookups: new AddonLookupLimiter(Date.now, 2) });
  t.after(harness.close);
  const adult = await issue(harness, ADULT);
  const other = await issue(harness, OTHER);
  await streamsOf(harness, adult, "movie", "tt1");
  await streamsOf(harness, adult, "movie", "tt1");
  const limited = await fetch(`${harness.base}/tv-addon/${bearerOf(adult)}/stream/movie/tt1.json`);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { streams: [] });
  assert.equal((await streamsOf(harness, other, "movie", "tt1")).streams.length, 1);
});

test("under the global cap an installation evicts its own ticket before another's", () => {
  const tickets = new AddonMediaTickets(() => 1_000, 2, 12 * 60 * 60_000, 2);
  const file = (sid: string, key: string) => ({
    kind: "local" as const, owner: { userId: ADULT, sid, expiresAt: 1_000 + 12 * 60 * 60_000 }, libraryId: LIBRARY, key, scope: "movie" as const,
  });
  const foreign = tickets.issue(file("addon-b", "lib_00000001:b.mp4"))!.id;
  const own = tickets.issue(file("addon-a", "lib_00000001:a.mp4"))!.id;
  tickets.issue(file("addon-a", "lib_00000001:c.mp4"));
  assert.ok(tickets.get(foreign));
  assert.equal(tickets.get(own), undefined);
});

test("a listing rechecks local copies and the installation after the addons answered", async (t) => {
  const started = deferred();
  const release = deferred();
  const harness = await mount({
    remoteStreams: async () => {
      started.resolve();
      await release.promise;
      return [{ url: "https://debrid.example/video.mp4", addonKey: "debrid", addonName: "Debrid" }];
    },
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);

  const ungranted = fetch(`${harness.base}/tv-addon/${bearerOf(manifestUrl)}/stream/movie/tt1.json`);
  await started.promise;
  const shared = harness.libraries.find((entry) => entry.id === LIBRARY)!;
  const before = shared.visibleTo;
  shared.visibleTo = [CHILD, OTHER];
  release.resolve();
  const afterUngrant = await (await ungranted).text();
  assert.equal(afterUngrant.includes("Heat"), false, "a library withdrawn during the lookup leaks no file name");
  assert.ok(afterUngrant.includes("Debrid"));
  shared.visibleTo = before;
});

test("an installation revoked while its addons answer gets no listing at all", async (t) => {
  let started = deferred();
  let release = deferred();
  const harness = await mount({
    remoteStreams: async () => {
      started.resolve();
      await release.promise;
      return [];
    },
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const pending = fetch(`${harness.base}/tv-addon/${bearerOf(manifestUrl)}/stream/movie/tt1.json`);
  await started.promise;
  assert.equal((await manager(harness, ADULT, undefined, { method: "DELETE", body: {} })).status, 200);
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("Heat"), false);
  started = deferred();
  release = deferred();
});

test("a source listed again with new provider headers gets a new ticket", async (t) => {
  let token = "first";
  const harness = await mount({
    remoteStreams: async () => [{
      url: "https://debrid.example/video.mp4", addonKey: "debrid", addonName: "Debrid",
      behaviorHints: { proxyHeaders: { request: { authorization: `Bearer ${token}` } } },
    }],
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);
  const first = (await streamsOf(harness, manifestUrl, "movie", "tt1")).streams[1]!;
  assert.equal((await streamsOf(harness, manifestUrl, "movie", "tt1")).streams[1]!.url, first.url, "unchanged headers reuse the ticket");
  token = "renewed";
  const renewed = (await streamsOf(harness, manifestUrl, "movie", "tt1")).streams[1]!;
  assert.notEqual(renewed.url, first.url);
  assert.equal((await fetch(renewed.url, { redirect: "manual" })).status, 302);
  assert.equal(harness.mediaStreams.at(-1)!.stream.behaviorHints?.proxyHeaders?.request?.authorization, "Bearer renewed");
});

test("a full global cap refuses a newcomer's first ticket instead of evicting another installation", () => {
  const tickets = new AddonMediaTickets(() => 1_000, 2, 12 * 60 * 60_000, 2);
  const file = (sid: string, key: string) => ({
    kind: "local" as const,
    owner: { userId: ADULT, sid, expiresAt: 1_000 + 12 * 60 * 60_000 }, libraryId: LIBRARY, key, scope: "movie" as const,
  });
  const a = tickets.issue(file("addon-a", "lib_00000001:a.mp4"))!.id;
  const b = tickets.issue(file("addon-a", "lib_00000001:b.mp4"))!.id;
  assert.equal(tickets.issue(file("addon-c", "lib_00000001:c.mp4")), undefined);
  assert.ok(tickets.get(a));
  assert.ok(tickets.get(b));
});

test("one listing never evicts a link it has already handed out", async (t) => {
  const harness = await mount({ tickets: (clock) => new AddonMediaTickets(clock, 10_000, 12 * 60 * 60_000, 1) });
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const { streams } = await streamsOf(harness, manifestUrl, "movie", "tt4");
  assert.equal(streams.length, 1, "with room for one link the listing offers one source");
  for (const stream of streams) {
    const response = await fetch(stream.url);
    assert.equal(response.status, 200, "every listed link works when the listing is sent");
    await response.body?.cancel();
  }
});

test("evicting a playing film's link to make room does not cut the open transfer", async (t) => {
  const harness = await mount({
    stallMedia: true,
    transferCheckMs: 5,
    tickets: (clock) => new AddonMediaTickets(clock, 10_000, 12 * 60 * 60_000, 1),
  });
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const playing = (await streamsOf(harness, manifestUrl, "movie", "tt1")).streams[0]!;
  const response = await fetch(playing.url);
  assert.equal(response.status, 200);
  assert.equal((await streamsOf(harness, manifestUrl, "movie", "tt5")).streams.length, 1, "browsing another title takes the only slot");
  const ended = cutOff(response);
  const alive = await Promise.race([ended.then(() => "cut"), new Promise((resolve) => setTimeout(() => resolve("alive"), 100))]);
  assert.equal(alive, "alive", "the film keeps playing while the account may still read it");
  harness.hidden.add(`${LIBRARY}/Heat.mkv`);
  assert.equal(await ended, true, "lost access still ends it");
});

test("a listing with one shared slot left offers one working link instead of three dead ones", () => {
  const tickets = new AddonMediaTickets(() => 1_000, 3, 12 * 60 * 60_000, 10);
  const file = (sid: string, key: string) => ({
    kind: "local" as const,
    owner: { userId: ADULT, sid, expiresAt: 1_000 + 12 * 60 * 60_000 }, libraryId: LIBRARY, key, scope: "movie" as const,
  });
  tickets.issue(file("addon-b", "lib_00000001:x.mp4"));
  tickets.issue(file("addon-b", "lib_00000001:y.mp4"));
  const handedOut = new Set<string>();
  for (const key of ["a", "b", "c"]) {
    const issued = tickets.issue(file("addon-a", `lib_00000001:${key}.mp4`), handedOut);
    if (issued) handedOut.add(issued.id);
  }
  assert.equal(handedOut.size, 1);
  for (const id of handedOut) assert.ok(tickets.get(id));
});

test("local media rechecks access after resolving the file", async (t) => {
  let duringPlayback = false;
  let harness!: Harness;
  harness = await mount({
    onResolveFile: (key) => {
      if (duringPlayback && key === `${LIBRARY}/Heat.mkv`) harness.settings.requireAdminTwoFactor = true;
    },
  });
  t.after(harness.close);
  const stream = (await streamsOf(harness, await issue(harness, ADMIN), "movie", "tt1")).streams[0]!;

  duringPlayback = true;
  const response = await fetch(stream.url);
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("0123456789abcdef"), false);
});

test("local subtitle rechecks access after reading the file", async (t) => {
  let duringPlayback = false;
  let harness!: Harness;
  harness = await mount({
    onResolveFile: (key) => {
      if (duringPlayback && key === `${LIBRARY}/Heat.en.vtt`) harness.settings.requireAdminTwoFactor = true;
    },
  });
  t.after(harness.close);
  await clearCompetingHeatVideos(harness);
  await writeHeatSidecar(harness, "Heat.en.vtt", "WEBVTT\n\nEnglish\n");
  const stream = (await streamsOf(harness, await issue(harness, ADMIN), "movie", "tt1")).streams[0]!;

  duringPlayback = true;
  const response = await fetch(stream.subtitles![0]!.url);
  assert.equal(response.status, 404);
  assert.equal((await response.text()).includes("English"), false);
});

test("media-server entries are rechecked after addon streams return", async (t) => {
  const started = deferred();
  const release = deferred();
  const harness = await mount({
    remoteStreams: async () => {
      started.resolve();
      await release.promise;
      return [];
    },
    mediaServerMatched: async (_authority, _owner, libraryId) => [
      publicRemoteStream(libraryId, "movie.1", { sourceId: "source-withdrawn" }),
    ],
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  const remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  harness.remoteLibraries.push(remote);
  harness.addons.push(addon("debrid", "Debrid", [ADULT]));
  const manifestUrl = await issue(harness, ADULT);

  const pending = streamsOf(harness, manifestUrl, "movie", "tt1");
  await started.promise;
  remote.enabled = false;
  release.resolve();
  const listing = await pending;
  assert.deepEqual(listing.streams.map((stream) => stream.behaviorHints?.filename), ["Heat.mkv"]);
});

test("addon playback grants stop when the addon is withdrawn from the account", async (t) => {
  const harness = await mount({
    remoteStreams: async () => [{
      url: "https://debrid.example/video.mp4",
      addonKey: "debrid",
      addonName: "Debrid",
      behaviorHints: { filename: "Film.mp4" },
    }],
  });
  t.after(harness.close);
  const granted = addon("debrid", "Debrid", [ADULT]);
  harness.addons.push(granted);
  const remote = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[1]!;

  assert.equal((await fetch(remote.url, { redirect: "manual" })).status, 302);
  assert.equal(harness.grants.at(-1)?.live?.(), true);
  granted.allowedUsers = [];
  assert.equal(harness.grants.at(-1)?.live?.(), false);
});

test("a child's addon playback grant stops when catalogue browsing is withdrawn", async (t) => {
  const harness = await mount({
    remoteStreams: async () => [{
      url: "https://debrid.example/video.mp4",
      addonKey: "debrid",
      addonName: "Debrid",
      behaviorHints: { filename: "Film.mp4" },
    }],
  });
  t.after(harness.close);
  harness.addons.push(addon("debrid", "Debrid", [CHILD]));
  const child = harness.users.find((entry) => entry.id === CHILD)!;
  const remote = (await streamsOf(harness, await issue(harness, ADMIN, CHILD), "movie", "tt1")).streams[1]!;

  assert.equal((await fetch(remote.url, { redirect: "manual" })).status, 302);
  assert.equal(harness.grants.at(-1)?.live?.(), true);
  child.catalogue = false;
  assert.equal(harness.grants.at(-1)?.live?.(), false);
});

test("deleting the installation revokes tickets and stops stalled playback", async (t) => {
  const harness = await mount({ stallMedia: true, transferCheckMs: 60_000 });
  t.after(harness.close);
  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;
  const response = await fetch(stream.url);
  assert.equal(response.status, 200);
  assert.equal(harness.active.size, 1);
  const oldSid = addonInstallationSid(harness.users.find((entry) => entry.id === ADULT)!)!;

  assert.equal((await manager(harness, ADULT, undefined, { method: "DELETE", body: {} })).status, 200);
  const ended = await Promise.race([
    cutOff(response),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 200)),
  ]);
  if (!ended) await response.body?.cancel().catch(() => undefined);
  assert.deepEqual(
    { stopped: harness.stoppedSessions.includes(oldSid), ended },
    { stopped: true, ended: true },
    "deleting the installation stops its session and destroys an open transfer",
  );
});

test("a stream from an addon whose provider changed while pending is dropped", async (t) => {
  const started = deferred();
  const release = deferred();
  const harness = await mount({
    remoteStreams: async () => {
      started.resolve();
      await release.promise;
      return [{ url: "https://debrid.example/video.mp4", addonKey: "debrid", addonName: "Debrid" }];
    },
  });
  t.after(harness.close);
  const provider = addon("debrid", "Debrid", [ADULT]);
  harness.addons.push(provider);
  const manifestUrl = await issue(harness, ADULT);

  const pending = streamsOf(harness, manifestUrl, "movie", "tt1");
  await started.promise;
  provider.manifest = { ...provider.manifest, version: "2.0.0" };
  release.resolve();
  assert.deepEqual((await pending).streams.map((stream) => stream.name), ["Stremio Offline"]);
});

test("remote posters use their own default lookup budget", async (t) => {
  const harness = await mount({ lookups: new AddonLookupLimiter(Date.now, 2) });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  harness.remoteLibraries.push(remoteLibrary(REMOTE, CONNECTION, { type: "movie" }));
  harness.mediaServerArtwork.set(`${REMOTE}\0item.1\0Primary`, { type: "image/jpeg", bytes: Buffer.from("poster") });
  const manifestUrl = await issue(harness, ADULT);
  const adult = harness.users.find((entry) => entry.id === ADULT)!;
  const poster = remoteArtUrlFor(harness, adult, REMOTE, "item.1", "poster");

  for (let request = 0; request < 3; request += 1) {
    assert.equal((await fetch(poster)).status, 200);
  }
  assert.equal((await streamsOf(harness, manifestUrl, "movie", "tt1")).streams.length, 1);
});

test("a playing transfer stops when its ticket expires", async (t) => {
  let now = Date.now();
  const harness = await mount({
    stallMedia: true,
    transferCheckMs: 10,
    tickets: () => new AddonMediaTickets(() => now),
  });
  t.after(harness.close);
  const stream = (await streamsOf(harness, await issue(harness, ADULT), "movie", "tt1")).streams[0]!;
  const response = await fetch(stream.url);
  assert.equal(response.status, 200);

  now += 13 * 60 * 60_000;
  const ended = await Promise.race([
    cutOff(response),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 200)),
  ]);
  if (!ended) await response.body?.cancel().catch(() => undefined);
  assert.equal(ended, true);
});

test("local title artwork is rechecked after the artwork read", async (t) => {
  const started = deferred();
  const release = deferred();
  let harness!: Harness;
  harness = await mount({
    titleArtwork: async (key, role) => {
      started.resolve();
      await release.promise;
      return harness.artwork.get(`${key}\0${role}`);
    },
  });
  t.after(harness.close);
  const manifestUrl = await issue(harness, ADULT);
  const heat = (await catalogOf(harness, manifestUrl, "movie", `lib.${LIBRARY}.movie`))
    .metas.find((meta) => meta.name === "Heat")!;

  const pending = fetch(heat.poster);
  await started.promise;
  harness.hidden.add(`${LIBRARY}/Heat`);
  release.resolve();
  assert.equal((await pending).status, 404);
});

test("remote artwork is rechecked after the provider read", async (t) => {
  let remote!: RemoteLibraryRecord;
  const harness = await mount({
    mediaServerArtwork: async () => {
      remote.enabled = false;
      return new Response(Buffer.from("remote-poster"), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  harness.remoteLibraries.push(remote);
  await issue(harness, ADULT);
  const adult = harness.users.find((entry) => entry.id === ADULT)!;

  assert.equal((await fetch(remoteArtUrlFor(harness, adult, REMOTE, "item.1", "poster"))).status, 404);
});

test("addon artwork is rechecked after the image read", async (t) => {
  const started = deferred();
  const release = deferred();
  const harness = await mount({
    addonCatalog: async () => [{
      id: "sosac:1",
      type: "movie",
      name: "Film",
      poster: "https://art.example/poster.jpg",
    }],
    onImageFetch: async () => {
      started.resolve();
      await release.promise;
    },
  });
  t.after(harness.close);
  const granted = catalogueAddon("sosac", "Sosáč", [ADULT]);
  harness.addons.push(granted);
  const manifestUrl = await issue(harness, ADULT);
  const art = (await catalogOf(harness, manifestUrl, "movie", addonCatalogueId("sosac", "popular"))).metas[0]!.poster;

  const pending = fetch(art);
  await started.promise;
  granted.allowedUsers = [];
  release.resolve();
  assert.equal((await pending).status, 404);
});

test("a subtitle sidecar hidden from the account is not listed", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const target = path.join(harness.root, "Secret.en.vtt");
  await writeFile(target, "WEBVTT\n\nEnglish\n");
  harness.files.set(`${NESTED}/Secret.en.vtt`, target);
  harness.adminOnly.add(`${NESTED}/Secret.en.vtt`);
  const listing = await streamsOf(harness, await issue(harness, ADULT), "movie", "tt4");
  const secret = listing.streams.find((stream) => stream.behaviorHints?.filename === "Secret.mkv")!;

  assert.equal("subtitles" in secret, false);
});

test("a relisted media-server source rechecks access before opening", async (t) => {
  let harness!: Harness;
  let remote!: RemoteLibraryRecord;
  let listing = 0;
  harness = await mount({
    tickets: () => new AddonMediaTickets(() => Date.now() + 1_000),
    mediaServerList: async (_authority, _owner, libraryId, itemId) => {
      listing += 1;
      if (listing === 1) {
        return [publicRemoteStream(libraryId, itemId, { sourceId: "source-1", stableKey: "stable-relist" })];
      }
      remote.enabled = false;
      harness.validResources.add("source-2");
      harness.resourceStreams.set("source-2", { url: "media-server:source-2" });
      return [publicRemoteStream(libraryId, itemId, { sourceId: "source-2", stableKey: "stable-relist" })];
    },
  });
  t.after(harness.close);
  harness.mediaConnections.push(mediaConnection(CONNECTION));
  remote = remoteLibrary(REMOTE, CONNECTION, { type: "movie" });
  harness.remoteLibraries.push(remote);
  const source = (await streamsOf(
    harness,
    await issue(harness, ADULT),
    "movie",
    remoteItemIdFor(REMOTE, "movie.1"),
  )).streams[0]!;

  assert.equal((await fetch(source.url, { redirect: "manual" })).status, 404);
  assert.equal(listing, 2);
});

test("an unknown media ticket is a bare 404, with no body a player would read as the film", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await fetch(`${harness.base}/tv-addon/media/${"a".repeat(43)}`, { headers: { range: "bytes=0-" } });
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("content-length"), "0");
  assert.equal(await response.text(), "");
});

const playerUrl = (manifestUrl: string, type: string, id: string, action: string, seconds: number, duration = 6_000) =>
  manifestUrl.replace(/manifest\.json$/, `player/${type}/${encodeURIComponent(id)}/action=${action}&currentTime=${seconds * 1000}&duration=${duration * 1000}.json`);
const sendEventAs = async (device: string, ...args: Parameters<typeof playerUrl>) => {
  const answer = await fetch(playerUrl(...args), { headers: { "user-agent": device } });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("access-control-allow-origin"), "*");
  return ((await answer.json()) as { success: boolean }).success;
};
const sendEvent = (...args: Parameters<typeof playerUrl>) => sendEventAs("tv", ...args);
const named = (name: string, over: Partial<MetaItem> = {}) =>
  ({ id: "x", type: "movie", name, poster: "https://img.example/p.jpg", ...over }) as MetaItem;

test("a player event is kept for the link's account under the app's own key", async (t) => {
  const harness = await mount({ titleMeta: async (type) => named(type === "movie" ? "Heat" : "The Show") });
  t.after(harness.close);
  const cat = catalogueAddon("cat", "Cat", [ADULT]);
  cat.manifest.resources = ["catalog", { name: "meta", types: ["movie", "series"], idPrefixes: ["tt"] }];
  harness.addons.push(cat);
  const link = await issue(harness, ADULT);
  assert.equal(await sendEvent(link, "movie", "tt1", "pause", 600), true);
  assert.equal(await sendEvent(link, "series", "tt2:1:2", "stop", 700), true);
  assert.deepEqual(harness.progress, [
    { userId: ADULT, trackers: false, body: {
      key: "movie:tt1", title: "Heat", poster: "https://img.example/p.jpg", position: 600, duration: 6_000, final: false,
    } },
    { userId: ADULT, trackers: false, body: {
      key: "series:tt2:1:2", title: "The Show · S1 · E2", poster: "https://img.example/p.jpg",
      series: { id: "tt2", name: "The Show", season: 1, episode: 2 }, position: 700, duration: 6_000, final: true,
    } },
  ]);
});

test("events that would erase or falsely finish a title are left out", async (t) => {
  let now = 0;
  const harness = await mount({ titleMeta: async () => named("Heat"), playerClock: () => now });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("cat", "Cat", [ADULT]));
  const link = await issue(harness, ADULT);
  assert.equal(await sendEvent(link, "movie", "tt1", "start", 0), false);
  assert.equal(await sendEvent(link, "movie", "tt1", "stop", 20), false);
  assert.equal(await sendEvent(link, "movie", "tt1", "start", 5_900), false, "a seek to the end is not the end");
  assert.equal(await sendEvent(link, "movie", "tt1", "pause", 600, 0), false);
  assert.equal(await sendEvent(link, "movie", "tt1", "ended", 600), false);
  assert.equal(await sendEvent(link, "tv", "tt1", "pause", 600), false);
  assert.equal(await sendEvent(link, "movie", "other:1", "pause", 600), false);
  await fetch(playerUrl(link, "movie", "tt1", "pause", 600), { method: "HEAD" });
  assert.deepEqual(harness.progress, []);
  await sendEvent(link, "movie", "tt1", "stop", 20);
  await sendEvent(link, "movie", "tt1", "start", 3_000);
  now += 2_900_000;
  assert.equal(await sendEvent(link, "movie", "tt1", "stop", 5_900), true);
  assert.equal(harness.progress.length, 1);
});

test("a library title without a catalogue is kept under its file, and only while it is visible", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const kid = harness.users.find((entry) => entry.id === CHILD)!;
  kid.catalogue = false;
  const link = await issue(harness, ADMIN, CHILD);
  assert.equal(await sendEvent(link, "movie", "tt1", "pause", 600), true);
  assert.equal(await sendEvent(link, "series", "tt2:1:1", "pause", 600), true);
  assert.equal(await sendEvent(link, "movie", "tt8", "pause", 600), false, "a film of a library the child does not see");
  assert.deepEqual(harness.progress.map(({ userId, body }) => [userId, body.key, body.path, body.title]), [
    [CHILD, `file:${LIBRARY}/Heat.mkv`, `${LIBRARY}/Heat.mkv`, "Heat"],
    [CHILD, `file:${LIBRARY}/Show.S01E01.mkv`, `${LIBRARY}/Show.S01E01.mkv`, "The Show · S1 · E1"],
  ]);
  assert.equal(harness.titleMetaCalls.length, 0);
});

test("an addon's own episode id is looked up in its episode list", async (t) => {
  const harness = await mount({
    titleMeta: async (_type, id) => id === "cat:9"
      ? named("Anime", { videos: [{ id: "cat:9:7", title: "Seven", season: 1, episode: 7 }] as MetaItem["videos"] })
      : null,
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("cat", "Cat", [ADULT]));
  const link = await issue(harness, ADULT);
  assert.equal(await sendEvent(link, "series", "cat:9:7", "pause", 600), true);
  assert.equal(await sendEvent(link, "series", "cat:9:8", "pause", 600), false);
  assert.deepEqual(harness.progress.map(({ body }) => body.key), ["series:cat:9:7"], "the key the web and Android TV read");
});

test("events of one link are written in the order they came", async (t) => {
  const gate = deferred();
  const asked = deferred();
  let lookups = 0;
  const harness = await mount({ titleMeta: async () => {
    lookups += 1;
    if (lookups === 1) { asked.resolve(); await gate.promise; }
    return named("Heat");
  } });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("cat", "Cat", [ADULT]));
  const link = await issue(harness, ADULT);
  const start = sendEvent(link, "movie", "tt1", "pause", 60);
  await asked.promise;
  const stop = sendEvent(link, "movie", "tt1", "stop", 900);
  gate.resolve();
  await Promise.all([start, stop]);
  assert.deepEqual(harness.progress.map(({ body }) => body.position), [60, 900]);
});

test("a link revoked during the title lookup writes nothing, and a flood is refused", async (t) => {
  let harness!: Harness;
  harness = await mount({
    playerEvents: new AddonLookupLimiter(Date.now, 1),
    titleMeta: async () => {
      harness.users.find((entry) => entry.id === ADULT)!.disabled = true;
      return named("Heat");
    },
  });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("cat", "Cat", [ADULT]));
  const link = await issue(harness, ADULT);
  assert.equal(await sendEvent(link, "movie", "tt1", "pause", 600), false);
  assert.deepEqual(harness.progress, []);
  assert.equal((await fetch(playerUrl(link, "movie", "tt1", "pause", 600))).status, 404);
  harness.users.find((entry) => entry.id === ADULT)!.disabled = false;
  assert.equal((await fetch(playerUrl(link, "movie", "tt1", "pause", 600))).status, 429);
});

const playing = async (t: { after(fn: () => unknown): void }, over: { id?: string; type?: string; key?: string; path?: string } = {}) => {
  let now = 1_000_000;
  let stamp = 0;
  const harness: Harness = await mount({
    titleMeta: async () => named("Heat"), playerClock: () => now, onProgress: (position) => keep(position),
  });
  t.after(harness.close);
  if (!over.path) harness.addons.push(catalogueAddon("cat", "Cat", [ADULT]));
  const link = await issue(harness, ADULT);
  const keep = (position: number) => harness.personalData.set(ADULT, { progress: { [over.key ?? "movie:tt1"]: {
    position, duration: 6_000, title: "Heat", path: over.path, updatedAt: `write-${stamp += 1}`,
  } } });
  let written = 0;
  return {
    harness,
    app: keep,
    forget: () => harness.personalData.set(ADULT, {}),
    wait: (seconds: number) => { now += seconds * 1000; },
    /** Sends an event and answers the position it left in the store, if it wrote one. */
    tv: async (action: string, position: number, duration = 6_000, device = "tv") => {
      await sendEventAs(device, link, over.type ?? "movie", over.id ?? "tt1", action, position, duration);
      if (harness.progress.length === written) return undefined;
      written = harness.progress.length;
      return harness.progress.at(-1)!.body.position;
    },
  };
};

test("opening a film at the client's own older position writes nothing until it plays on", async (t) => {
  const { app, wait, tv } = await playing(t);
  app(3_600);
  assert.equal(await tv("start", 0), undefined);
  wait(2);
  assert.equal(await tv("start", 1_200), undefined, "the jump to the remembered place");
  wait(5);
  assert.equal(await tv("pause", 1_205), undefined);
  assert.equal(await tv("stop", 1_205), undefined);
  assert.equal(await tv("stop", 1_205), undefined, "a repeated stop");
  assert.equal(await tv("start", 0), undefined);
  wait(3);
  assert.equal(await tv("stop", 1_200), undefined, "a jump nobody announced");
  assert.equal(await tv("start", 1_200), undefined);
  wait(600);
  assert.equal(await tv("pause", 1_800), 1_800);
  assert.equal(await tv("start", 1_190), 1_190, "a seek back in a film that plays");
  assert.equal(await tv("stop", 1_200), 1_200);
});

test("a player left open on the TV does not take back what the app went on with", async (t) => {
  const { app, wait, tv } = await playing(t);
  await tv("start", 600);
  wait(600);
  assert.equal(await tv("pause", 1_200), 1_200);
  app(3_600);
  assert.equal(await tv("stop", 1_200), undefined);
  await tv("start", 1_200);
  app(3_700);
  wait(1_500);
  assert.equal(await tv("stop", 2_700), 2_700, "the TV really played on, so it is the newest");
});

test("a film continued elsewhere after the TV was switched off is opened anew", async (t) => {
  const { app, wait, tv } = await playing(t);
  await tv("start", 600);
  wait(600);
  assert.equal(await tv("pause", 1_200), 1_200);
  app(3_600);
  wait(3_600);
  assert.equal(await tv("start", 0, 0), undefined, "before the client knows the length");
  wait(2);
  assert.equal(await tv("start", 1_200), undefined);
  wait(5);
  assert.equal(await tv("stop", 1_205), undefined);
});

test("a library title finished in the app does not come back from the TV", async (t) => {
  for (const [type, id, file] of [["movie", "tt1", "Heat.mkv"], ["series", "tt2:1:2", "Show.S01E02.mkv"]] as const) {
    const { forget, wait, tv } = await playing(t, { type, id, key: `${type}:${id}`, path: `${LIBRARY}/${file}` });
    await tv("start", 600);
    wait(600);
    assert.equal(await tv("pause", 1_200), 1_200);
    forget();
    wait(4_000);
    assert.equal(await tv("start", 1_200), undefined);
    assert.equal(await tv("stop", 1_205), undefined);
  }
});

test("a phone on the same link is a playing of its own", async (t) => {
  const { wait, tv } = await playing(t);
  const phone = (action: string, position: number) => tv(action, position, 6_000, "phone");
  await tv("start", 600);
  wait(600);
  assert.equal(await tv("pause", 1_200), 1_200);
  await phone("start", 1_200);
  wait(2_400);
  assert.equal(await phone("pause", 3_600), 3_600);
  assert.equal(await tv("stop", 1_200), undefined);
  assert.equal(await phone("stop", 3_600), 3_600);
});

test("a film opened while its name cannot be read is still only opened", async (t) => {
  let known = false;
  const harness = await mount({ titleMeta: async () => known ? named("Heat") : null });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("cat", "Cat", [ADULT]));
  const link = await issue(harness, ADULT);
  assert.equal(await sendEvent(link, "movie", "tt78", "start", 1_200), false);
  known = true;
  assert.equal(await sendEvent(link, "movie", "tt78", "stop", 1_205), false);
  assert.equal(harness.progress.length, 0);
});

test("a metadata outage keeps the known title, and an addon lost meanwhile writes nothing", async (t) => {
  let lose = false;
  let harness!: Harness;
  harness = await mount({ titleMeta: async () => {
    if (!lose) return null;
    harness.addons.length = 0;
    return named("Heat");
  } });
  t.after(harness.close);
  harness.addons.push(catalogueAddon("cat", "Cat", [ADULT]));
  harness.personalData.set(ADULT, { progress: { "movie:tt77": {
    position: 60, duration: 6_000, title: "Known", updatedAt: "2026-01-01T00:00:00.000Z",
  } } });
  const link = await issue(harness, ADULT);
  assert.equal(await sendEvent(link, "movie", "tt77", "pause", 600), true);
  assert.equal(harness.progress[0]!.body.title, "Known");
  lose = true;
  assert.equal(await sendEvent(link, "movie", "tt78", "pause", 600), false);
  assert.equal(harness.progress.length, 1);
});

test("an episode the library lacks and a title bound to TMDB each keep the right key", async (t) => {
  const harness = await mount({ titleMeta: async () => named("The Show") });
  t.after(harness.close);
  harness.titleFiles.set(`${LIBRARY}/Mapped`, [{ key: `${LIBRARY}/Mapped.mkv`, libraryId: LIBRARY, size: 1, modified: "2026-01-01" }]);
  const link = await issue(harness, ADULT);
  assert.equal(await sendEvent(link, "series", "tt2:9:9", "pause", 600), true);
  harness.addons.push(catalogueAddon("cat", "Cat", [ADULT]));
  assert.equal(await sendEvent(link, "movie", "tt42", "pause", 600), true);
  assert.deepEqual(harness.progress.map(({ body }) => body.key), ["series:tt2:9:9", `file:${LIBRARY}/Mapped.mkv`]);
});
