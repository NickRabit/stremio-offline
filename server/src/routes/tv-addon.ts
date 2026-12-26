import type express from "express";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  addonInstallationActive,
  addonInstallationSid,
  issueAddonInstallation,
  readAddonInstallation,
  readAddonInstallationAccount,
  rememberAddonInstallation,
  revealAddonInstallation,
  revokeAddonInstallation,
} from "../addon-installation.js";
import { distinctMetas } from "../addon-meta.js";
import { allowedAddons, declaresExtra, orderedForUser, orderFor, requiredExtras, storeOrderSource, STREAM_TIMEOUT_MS, streams as addonStreams, supports } from "../addons.js";
import type { AirPlayAccess } from "../airplay-access.js";
import { addonIdentity } from "../addon-identity.js";
import { verifyPassword } from "../auth.js";
import { build } from "../build.js";
import { AppError } from "../errors.js";
import type { ImageProxy } from "../images.js";
import {
  libraryFor,
  libraryPath,
  libraryVisible,
  parseLibraryPath,
  posixBase,
  posixDir,
  visibleLibraries,
  type LibraryRecord,
  type Viewer,
} from "../libraries.js";
import { localCopySummary } from "../library-file-facts.js";
import { offeredSidecars, sidecarLanguage } from "../library-sidecars.js";
import { listedLocalCopyEvidence } from "../local-copy-admission.js";
import { REMOTE_IMAGE_CACHE_CONTROL, requestItemId, remoteLibraryVisibleTo, type MediaServerAuthority, type MediaServerBrowsePage, type MediaServerDetail, type MediaServerManager } from "../media-server-manager.js";
import type { MediaServerSources } from "../media-server-sources.js";
import { openRemoteContent } from "../media-server-reference.js";
import type { MediaConnectionRecord, PublicRemoteItem, RemoteLibraryRecord, RemoteLibraryType } from "../media-server-types.js";
import { ResourceError, safeSourceText, type MediaResources, type ResourceOwner } from "../media-resources.js";
import type { MediaInfo } from "../probe.js";
import { authRequestLimiter } from "../request-limits.js";
import { ForbiddenError } from "../roles.js";
import { HOME_BUILTIN_LABELS, withEpisodeNaming, type HomeCard, type BuiltinHomeRowId, type HomeRowId } from "../home.js";
import { homeCatalogExtras } from "../home-catalogs.js";
import { uiText } from "../notifications/render.js";
import { normalizeLanguage, stremioLanguage, UI_LANGUAGES } from "../language.js";
import { heightFromListing } from "../source-addon-evidence.js";
import { sourceVideoFacts } from "../source-rule-verdict.js";
import { acceptedEncodings } from "../static-assets.js";
import { readSubtitleFile } from "../subtitle-file.js";
import { subtitleVtt } from "../subtitle-text.js";
import { matchFactor, spendFactor } from "../two-factor.js";
import { audioLabel, heightLabel, rangeLabel, sourceFactsLine, sourceLanguagesLine, videoCodecLabel } from "../tv-source-label.js";
import type { AddonRecord, CatalogDefinition, MetaItem, PublicStream, StreamItem } from "../types.js";
import { findUserById, twoFactorSetupRequired, USER_ID, type UserRecord } from "../users.js";
import { clientAddress } from "../client-address.js";
import type { VerifyAccount } from "./auth.js";
import { asyncRoute, type RouteContext } from "./context.js";
import type { HomeBuilder } from "./home.js";
import type { StoredProgress, WatchedMarker } from "../store.js";
import { PROGRESS_DONE, PROGRESS_MIN_SECONDS, type PersonalApi, type ProgressReport } from "./personal.js";

const ADDON_MOVIE_ID = /^tt\d{1,10}$/;
const ADDON_SERIES_ID = /^(tt\d{1,10}):(\d{1,4}):(\d{1,4})$/;
const ADDON_SOFF_MOVIE = /^soff:[A-Za-z0-9_-]{22}$/;
const ADDON_SOFF_EPISODE = /^soff:([A-Za-z0-9_-]{22}):(\d{1,4}):(\d{1,4})$/;
const ADDON_REMOTE_ITEM = /^soffr:([A-Za-z0-9_-]+)\.(.+)$/;
const ADDON_IMAGE_TITLE = /^[A-Za-z0-9_-]{22}$/;
const ADDON_IMAGE_SIGNATURE = /^[A-Za-z0-9_-]{32}$/;
const ADDON_CATALOGUE_ID = /^ad\.([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{1,400})$/;
const ADDON_CATALOGUE_SOURCE = /^[A-Za-z0-9_.:%-]+$/;
const ADDON_TICKET_ID = /^[A-Za-z0-9_-]{43}$/;
const ADDON_BEARER = /^usr_[a-f0-9]{8}\.[A-Za-z0-9_-]{43}$/;
/** The paths under a link that count as using it. */
const ADDON_USE_PATH = /^\/(manifest\.json|catalog\/|meta\/|stream\/|player\/)/;
/** The only hash the protocol's subtitle addons know; anything else is not passed on. */
const OPENSUBTITLES_HASH = /^[0-9a-f]{16}$/i;
const ADDON_TICKET_TTL_MS = 12 * 60 * 60_000;
const ADDON_TICKET_LIMIT = 10_000;
const ADDON_TICKET_INSTALLATION_LIMIT = 1_000;
const ADDON_LOOKUP_WINDOW_MS = 60_000;
/** Opening titles: their sources and the subtitles that are read from a media server. */
const ADDON_SOURCE_LOOKUP_LIMIT = 120;
/** Rows, searches and details. A client may ask for every row again each time its board opens,
 *  and one search asks every searchable row at once. */
const ADDON_LOOKUP_LIMIT = 300;
/** Player events: a start, a pause, a stop or a settled seek. */
const ADDON_PLAYER_EVENT_LIMIT = 120;
/** Nuvio waits ten seconds for each event before it sends the next one. */
const ADDON_PLAYER_TITLE_DEADLINE_MS = 8_000;
/** A client opens a film where it remembers it, sometimes at zero first and then with a jump. */
const ADDON_PLAYER_SETTLE_MS = 60_000;
const ADDON_PLAY_LIMIT = 10_000;
/** At most this many pages of one series' episodes (100 each) are read for one detail. */
const REMOTE_EPISODE_PAGE_LIMIT = 50;
/** Remote titles remembered by IMDb id for the source lookup that follows a row. */
const REMOTE_TITLE_HINT_LIMIT = 20_000;
/** The longest title the provider lookup accepts as a search term. */
const REMOTE_TITLE_HINT_MAX = 256;
const REMOTE_EPISODES_DEADLINE_MS = 20_000;
/** Remote posters a TV may fetch per installation and minute: a board page is up to a hundred
 *  of them, and they must not spend the budget the rows and sources need. */
const REMOTE_ART_LIMIT = 1_200;
/** The Nuvio apps give an addon 60 seconds and then drop its whole answer, the library copies
 *  included. Addons and media servers are waited for no longer than this. */
const TV_SOURCE_LIST_DEADLINE_MS = 50_000;
/** How long a TV's source list waits for the descriptions of its library files. */
const TV_SOURCE_FACTS_DEADLINE_MS = 1_000;
const TV_SUBTITLE_LIMIT = 10;
const COMPRESS_FROM_BYTES = 8 * 1024;
const ADDON_TRANSFER_CHECK_MS = 5_000;
const REMOTE_PAGE_TTL_MS = 30 * 60_000;
const REMOTE_PAGE_LIMIT = 2_000;
const REMOTE_ART_MAX_BYTES = 5 * 1024 * 1024;
const ADDON_TITLE_CACHE_MS = 30_000;
const ADDON_TITLE_CACHE_LIMIT = 200;
const ADDON_HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;

const isTvAddonUrl = (url: string): boolean => {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false;
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep the raw path when it is not valid percent-encoding.
  }
  return pathname.toLowerCase().includes("/tv-addon/");
};

const ticketString = (value: unknown, max = 2_000): string | undefined =>
  typeof value === "string" ? value.slice(0, max) : undefined;

const ticketLanguages = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const languages: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    languages.push(entry.slice(0, 64));
    if (languages.length === 32) break;
  }
  return languages.length ? languages : undefined;
};

/** Null when the headers cannot be kept whole; dropping one would change what is played. */
const ticketHeaders = (value: unknown): Record<string, string> | undefined | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const headers: Record<string, string> = {};
  let count = 0;
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const header = (value as Record<string, unknown>)[key];
    if (typeof header !== "string") continue;
    if (key.length > 256 || header.length > 4_096 || ++count > 32) return null;
    headers[key] = header;
  }
  return headers;
};

/** Undefined when an identity-bearing value (the url, a proxy header) is too large to keep
 *  whole: a shortened one would play, and be reused as, a different source. */
function ticketStream(item: StreamItem): StreamItem | undefined {
  const stream: StreamItem = {};
  for (const key of ["url", "infoHash", "externalUrl"] as const) {
    const value = item[key];
    if (typeof value !== "string") continue;
    if (value.length > 8_192) return undefined;
    stream[key] = value;
  }
  for (const key of ["name", "title", "description", "addonKey", "addonName"] as const) {
    const value = ticketString(item[key]);
    if (value !== undefined) stream[key] = value;
  }
  if (typeof item.fileIdx === "number" && Number.isFinite(item.fileIdx)) stream.fileIdx = item.fileIdx;
  const audioLanguages = ticketLanguages(item.audioLanguages);
  const subtitleLanguages = ticketLanguages(item.subtitleLanguages);
  if (audioLanguages) stream.audioLanguages = audioLanguages;
  if (subtitleLanguages) stream.subtitleLanguages = subtitleLanguages;
  if (typeof item.audioLanguagesGuessed === "boolean") stream.audioLanguagesGuessed = item.audioLanguagesGuessed;
  if (Array.isArray(item.subtitles)) {
    const subtitles = item.subtitles.slice(0, 50).flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const url = ticketString(entry.url, 4_096);
      if (url === undefined) return [];
      const copy: NonNullable<StreamItem["subtitles"]>[number] = { url };
      for (const key of ["lang", "title", "addonKey", "addonName", "id"] as const) {
        const value = ticketString(entry[key], 512);
        if (value !== undefined) copy[key] = value;
      }
      return [copy];
    });
    if (subtitles.length) stream.subtitles = subtitles;
  }
  const hints = item.behaviorHints;
  if (hints && typeof hints === "object") {
    const behaviorHints: NonNullable<StreamItem["behaviorHints"]> = {};
    const filename = ticketString(hints.filename, 512);
    const bingeGroup = ticketString(hints.bingeGroup, 512);
    if (filename !== undefined) behaviorHints.filename = filename;
    if (bingeGroup !== undefined) behaviorHints.bingeGroup = bingeGroup;
    if (typeof hints.notWebReady === "boolean") behaviorHints.notWebReady = hints.notWebReady;
    if (typeof hints.videoSize === "number" && Number.isFinite(hints.videoSize)) behaviorHints.videoSize = hints.videoSize;
    const request = ticketHeaders(hints.proxyHeaders?.request);
    const response = ticketHeaders(hints.proxyHeaders?.response);
    if (request === null || response === null) return undefined;
    if (request || response) behaviorHints.proxyHeaders = { ...(request ? { request } : {}), ...(response ? { response } : {}) };
    if (Object.keys(behaviorHints).length) stream.behaviorHints = behaviorHints;
  }
  return stream;
}

/** What the client compares to go on with the next episode by itself. Opaque: an addon's own
 *  group may name a service or an account. */
const continuationGroup = (...parts: string[]): string =>
  `so-${createHash("sha256").update(JSON.stringify(parts)).digest("base64url").slice(0, 22)}`;

const lowestBy = <T>(items: readonly T[], keyOf: (item: T) => string, qualityOf: (item: T) => number): Map<string, number> => {
  const lowest = new Map<string, number>();
  for (const item of items) lowest.set(keyOf(item), Math.min(lowest.get(keyOf(item)) ?? Infinity, qualityOf(item)));
  return lowest;
};

/** `title` is the older name of `description`; an addon may send either. */
function addonSourceText(item: StreamItem, manifestUrl: string): { name: string; title: string | undefined; filename: string | undefined } {
  // On its own: a part of the source's address may stand in its file name, the addon's key may not.
  const addonAddress = { url: addonSecretsUrl(manifestUrl) } as StreamItem;
  const addonKeys = { url: addonSecretsUrl(manifestUrl, "http://addon.invalid") } as StreamItem;
  const clean = (value: unknown) => safeSourceText(safeSourceText(value, item), addonAddress)?.trim() || undefined;
  const lines = (value: unknown) => typeof value === "string" ? value.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  // The addon's own name may be its host; it heads its rows too, so only a key is taken out.
  const provider = safeSourceText(safeSourceText(item.addonName, item), addonKeys)?.trim() || "Stremio Offline";
  const filename = clean(item.behaviorHints?.filename);
  const text = clean(item.title) ?? clean(item.description);
  const known = new Set([item.addonName ?? "", ...lines(text)].map((line) => line.toLowerCase()));
  const own = lines(item.name).filter((line) => !known.has(line.toLowerCase())).flatMap((line) => clean(line) ?? []);
  return text
    ? { name: [provider, ...own].join("\n"), title: text, filename }
    : { name: provider, title: clean(item.name), filename };
}

/** The addon's host and the parts of its address that look like a key. The rest are words such
 *  as "stremio" or "1080p", which a description may use. */
function addonSecretsUrl(manifestUrl: string, origin = URL.parse(manifestUrl)?.origin): string {
  const url = URL.parse(manifestUrl);
  if (!url) return "";
  const key = (part: string) => part.length >= 8 || (part.length >= 6 && /\d/.test(part));
  const parts = url.pathname.split("/").filter((part) => part !== "manifest.json");
  const keys = [...parts, ...url.searchParams.values()].filter(key);
  return `${origin}/?${new URLSearchParams(keys.map((value) => ["key", value]))}`;
}

export interface AddonLocalCopy {
  key: string;
  libraryId: string;
  size: number;
  modified: string;
}

export interface AddonLocalCopyFacts {
  info: MediaInfo;
  subtitleSidecars: readonly (string | undefined)[];
}

export interface AddonLibraryTitle {
  key: string;
  libraryId: string;
  kind: "movie" | "series";
  name: string;
  label: string;
  year?: string;
  description?: string;
  catalogId?: string;
  added: string;
}

interface AddonTicketBase {
  owner: ResourceOwner;
  scope: "movie" | "series";
  issuedAt: number;
  expiresAt: number;
}

export interface AddonLocalTicket extends AddonTicketBase {
  kind: "local";
  libraryId: string;
  key: string;
}

export interface AddonSubtitleTicket extends AddonTicketBase {
  kind: "subtitle";
  libraryId: string;
  key: string;
  language?: string;
}

export interface AddonRemoteTicket extends AddonTicketBase {
  kind: "remote";
  addonKey: string;
  stream: StreamItem;
  opened?: { resourceId: string; playbackId: string };
}

/** How a media-server source was found, so a ticket whose listed source has expired can find
 *  the same version again under the account's current permissions. */
export type MediaServerSourceLookup =
  | { item: string }
  | { match: string; type: "movie" | "series"; hint?: string };

export interface AddonMediaServerTicket extends AddonTicketBase {
  kind: "media-server";
  sourceId: string;
  libraryId: string;
  /** The version's own identity, the same in every listing. */
  stableKey?: string;
  lookup?: MediaServerSourceLookup;
  opened?: { resourceId: string; playbackId: string };
}

export interface AddonMediaServerSubtitleTicket extends AddonTicketBase {
  kind: "media-server-subtitle";
  sourceId: string;
  libraryId: string;
  stableKey?: string;
  lookup?: MediaServerSourceLookup;
  subtitleIndex: number;
  language?: string;
}

export type AddonMediaTicket =
  | AddonLocalTicket
  | AddonSubtitleTicket
  | AddonRemoteTicket
  | AddonMediaServerTicket
  | AddonMediaServerSubtitleTicket;
type AddonTicketInput =
  | Omit<AddonLocalTicket, "issuedAt" | "expiresAt">
  | Omit<AddonSubtitleTicket, "issuedAt" | "expiresAt">
  | Omit<AddonRemoteTicket, "issuedAt" | "expiresAt">
  | Omit<AddonMediaServerTicket, "issuedAt" | "expiresAt">
  | Omit<AddonMediaServerSubtitleTicket, "issuedAt" | "expiresAt">;

/** Opaque media URLs with a bounded in-memory lifetime. A repeated stream lookup reuses
 *  a fresh ticket for the same source, and one installation can only evict its own tickets. */
export class AddonMediaTickets {
  private entries = new Map<string, AddonMediaTicket>();
  private byFile = new Map<string, string>();
  private perInstallation = new Map<string, Set<string>>();
  private prunedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private now = Date.now,
    private limit = ADDON_TICKET_LIMIT,
    private ttlMs = ADDON_TICKET_TTL_MS,
    private installationLimit = ADDON_TICKET_INSTALLATION_LIMIT,
  ) {}

  private fileKey(ticket: AddonTicketInput | AddonMediaTicket): string {
    if (ticket.kind === "subtitle") return `${ticket.owner.sid}\0subtitle:${ticket.libraryId}\0${ticket.key}`;
    if (ticket.kind === "media-server-subtitle") {
      return `${ticket.owner.sid}\0media-server-subtitle:${ticket.sourceId}\0${ticket.subtitleIndex}`;
    }
    return ticket.kind === "local"
      ? `${ticket.owner.sid}\0${ticket.libraryId}\0${ticket.key}`
      : ticket.kind === "remote"
        ? `${ticket.owner.sid}\0addon:${ticket.addonKey}\0${createHash("sha256")
          .update(JSON.stringify([ticket.stream.url, ticket.stream.behaviorHints?.proxyHeaders ?? null]))
          .digest("base64url")}`
        : `${ticket.owner.sid}\0media-server:${ticket.sourceId}`;
  }

  private remove(id: string): void {
    const ticket = this.entries.get(id);
    if (!ticket) return;
    this.entries.delete(id);
    const fileKey = this.fileKey(ticket);
    if (this.byFile.get(fileKey) === id) this.byFile.delete(fileKey);
    const own = this.perInstallation.get(ticket.owner.sid);
    own?.delete(id);
    if (own?.size === 0) this.perInstallation.delete(ticket.owner.sid);
  }

  private prune(force = false) {
    const now = this.now();
    if (!force && now - this.prunedAt < 30_000) return;
    this.prunedAt = now;
    for (const [id, ticket] of this.entries) if (ticket.expiresAt <= now) this.remove(id);
  }

  /** The oldest ticket of this installation that the caller has not just handed out. */
  private evictable(own: Set<string>, keep: ReadonlySet<string>): string | undefined {
    for (const id of own) if (!keep.has(id)) return id;
    return undefined;
  }

  /** Undefined when no room can be made: another installation's live links, and the links
   *  `keep` names (those already in the response being built), are never evicted for it. */
  issue(ticket: AddonTicketInput, keep: ReadonlySet<string> = new Set()): { id: string; ticket: AddonMediaTicket } | undefined {
    this.prune();
    const now = this.now();
    const fileKey = this.fileKey(ticket);
    const reusable = this.byFile.get(fileKey);
    const existing = reusable ? this.entries.get(reusable) : undefined;
    if (reusable && existing && existing.owner.userId === ticket.owner.userId && existing.expiresAt - now > this.ttlMs / 2) {
      this.touch(reusable, existing);
      return { id: reusable, ticket: existing };
    }
    const own = this.perInstallation.get(ticket.owner.sid) ?? new Set<string>();
    if (this.entries.size >= this.limit) this.prune(true);
    while (own.size >= this.installationLimit || this.entries.size >= this.limit) {
      // Under pressure an installation gives up its own least recently used ticket, never
      // anyone else's.
      const victim = this.evictable(own, keep);
      if (!victim) return undefined;
      this.remove(victim);
    }
    const id = randomBytes(32).toString("base64url");
    const stored = { ...ticket, issuedAt: now, expiresAt: now + this.ttlMs } as AddonMediaTicket;
    this.entries.set(id, stored);
    this.byFile.set(fileKey, id);
    own.add(id);
    this.perInstallation.set(ticket.owner.sid, own);
    return { id, ticket: stored };
  }

  /** Marks a ticket as just used, so a film being played is the last thing evicted. */
  private touch(id: string, ticket: AddonMediaTicket): void {
    this.entries.delete(id);
    this.entries.set(id, ticket);
    const own = this.perInstallation.get(ticket.owner.sid);
    if (own?.delete(id)) own.add(id);
  }

  expired(ticket: AddonMediaTicket): boolean {
    return ticket.expiresAt <= this.now();
  }

  get(id: string): AddonMediaTicket | undefined {
    this.prune();
    if (!ADDON_TICKET_ID.test(id)) return undefined;
    const ticket = this.entries.get(id);
    if (!ticket) return undefined;
    if (ticket.expiresAt <= this.now()) {
      this.remove(id);
      return undefined;
    }
    this.touch(id, ticket);
    return ticket;
  }

  revokeInstallation(installationSid: string): void {
    for (const id of [...(this.perInstallation.get(installationSid) ?? [])]) this.remove(id);
  }
}

/** A fixed window per installation: a TV opens a few titles a minute, a loop opens hundreds. */
export class AddonLookupLimiter {
  private windows = new Map<string, { startedAt: number; count: number }>();

  constructor(private now = Date.now, private limit = ADDON_LOOKUP_LIMIT, private windowMs = ADDON_LOOKUP_WINDOW_MS) {}

  allow(installationSid: string): boolean {
    const now = this.now();
    if (this.windows.size > 10_000) {
      for (const [sid, window] of this.windows) if (now - window.startedAt >= this.windowMs) this.windows.delete(sid);
    }
    const window = this.windows.get(installationSid);
    if (!window || now - window.startedAt >= this.windowMs) {
      this.windows.set(installationSid, { startedAt: now, count: 1 });
      return true;
    }
    window.count += 1;
    return window.count <= this.limit;
  }
}

interface RemotePageCursor {
  cursor: string;
  at: number;
}

/** Opaque provider cursors addressed by the numeric skip a TV sends. */
export class RemotePageCursors {
  private entries = new Map<string, RemotePageCursor>();

  constructor(
    private now = Date.now,
    private limit = REMOTE_PAGE_LIMIT,
    private ttlMs = REMOTE_PAGE_TTL_MS,
  ) {}

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.cursor;
  }

  remember(key: string, cursor: string): void {
    this.entries.delete(key);
    this.entries.set(key, { cursor, at: this.now() });
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

type TvMediaServerManager = Pick<MediaServerManager, "browseDirectory" | "itemDetail" | "itemEpisodes" | "readArtwork">;
type TvMediaServerSources = Pick<MediaServerSources, "list" | "matched" | "assertCurrent" | "readSubtitle">;

export interface TvMediaServerDeps {
  manager: TvMediaServerManager;
  sources: TvMediaServerSources;
}

export interface TvAddonDeps extends RouteContext {
  /** The account's password and code check with its failure record (`registerAuthRoutes`). */
  verifyAccount: VerifyAccount;
  home: HomeBuilder;
  recordProgress: PersonalApi["recordProgress"];
  actAsInstallation(req: express.Request, bearer: string): UserRecord | undefined;
  libraryTarget(value: string, viewer: Viewer | undefined): Promise<string>;
  nestedHidden(library: LibraryRecord, relative: string, viewer: Viewer | undefined): boolean;
  /** `nestedHidden` for one library with the carve-outs worked out once, for whole listings. */
  nestedHiddenTest?(library: LibraryRecord, viewer: Viewer): (relative: string) => boolean;
  localCopies(type: string, id: string, viewer: Viewer): Promise<AddonLocalCopy[]>;
  localCopyFacts?(copies: AddonLocalCopy[]): Promise<Map<string, AddonLocalCopyFacts>>;
  libraryTitles(viewer: Viewer): Promise<AddonLibraryTitle[]>;
  titleFiles(key: string, viewer: Viewer): Promise<Array<AddonLocalCopy & { season?: number; episode?: number }>>;
  titleArtwork(key: string, role: "poster" | "background"): Promise<string | undefined>;
  imdbOfTmdb(kind: "movie" | "series", tmdb: number): string | undefined;
  /** Counts a TV viewing in the statistics: once per viewing, and the bytes of `res` when the
   *  NAS sends them itself (a proxied source is counted where it is proxied). */
  countPlayback?(id: string, user: UserRecord, what: { file: string } | { stream: StreamItem }, res?: express.Response): void;
  trackMedia(owner: ResourceOwner, res: express.Response, resourceId?: string, subject?: {
    device?: boolean;
    addonKey?: string;
    libraryId?: string;
  }): void;
  tickets: AddonMediaTickets;
  remoteStreams?(addons: AddonRecord[], type: string, id: string, signal?: AbortSignal, withinMs?: number): Promise<StreamItem[]>;
  mediaResources: Pick<MediaResources, "mediaStream" | "get">;
  airplayAccess: Pick<AirPlayAccess, "create" | "keep" | "url">;
  lookups?: AddonLookupLimiter;
  /** Opening a title has its own budget: a search across many rows must not close the film. */
  sourceLookups?: AddonLookupLimiter;
  playerEvents?: AddonLookupLimiter;
  playerClock?: () => number;
  /** The remote poster budget, separate from `lookups` (tests pass their own). */
  remoteArtLookups?: AddonLookupLimiter;
  /** Titles a remote row showed under an IMDb id, so the source lookup for that id can ask
   *  the provider by name instead of starting from scratch. */
  remoteTitleHints?: RemotePageCursors;
  /** How long one series detail may spend reading its episodes; tests shorten it. */
  remoteEpisodesDeadlineMs?: number;
  transferCheckMs?: number;
  /** One page of an addon catalogue: the app's own fetch, through the shared page cache. */
  addonCatalog(addon: AddonRecord, type: string, id: string, extra: { search?: string; skip: number; genre?: string },
    signal: AbortSignal): Promise<MetaItem[]>;
  /** The app's merged metadata for a title, as the detail page reads it (`cachedMeta` in index.ts). */
  titleMeta(type: string, id: string, language: string, viewer: Viewer, signal: AbortSignal): Promise<MetaItem | null>;
  /** The account's interface language (`store.prefs(id).uiLanguage`). */
  languageOf(userId: string): string;
  libraryKey(path: string): string | undefined;
  /** The app's image proxy: rewrite a meta's artwork to `/api/image/<id>`, and read an id back. */
  images: Pick<ImageProxy, "rewriteMeta" | "fetch" | "readCached" | "source">;
  authorityOf(req: express.Request): MediaServerAuthority;
  mediaServerTv?: TvMediaServerDeps;
  remoteLookupTimeoutMs?: number;
  remotePageCursors?: RemotePageCursors;
}

const addonHeaders = (res: express.Response) => {
  res.setHeader("cache-control", "private, no-store, max-age=0");
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, HEAD, OPTIONS");
  res.setHeader("access-control-allow-headers", "Range");
  res.setHeader("access-control-expose-headers", "Content-Length, Content-Range, Accept-Ranges");
  res.setHeader("cross-origin-resource-policy", "cross-origin");
};

const notFound = (res: express.Response) => {
  addonHeaders(res);
  res.status(404).json({ error: "Not found." });
};
/** A player reads the body of a media answer as the film, so a missing one says so with the status alone. */
const mediaNotFound = (res: express.Response) => {
  addonHeaders(res);
  res.status(404).setHeader("content-length", "0").end();
};

/** Rows and episode lists repeat themselves: a hundred films or a long series shrink to a
 *  fraction, which a TV on Wi-Fi or away from home notices. Compressed in one go, about a
 *  millisecond: a wait here would let access end between the last check and the answer. */
const sendJson = (req: express.Request, res: express.Response, value: unknown): void => {
  const body = Buffer.from(JSON.stringify(value));
  res.type("json");
  if (body.length < COMPRESS_FROM_BYTES) return void res.send(body);
  res.vary("Accept-Encoding");
  if (!acceptedEncodings(req.get("accept-encoding")).includes("gzip")) return void res.send(body);
  res.setHeader("content-encoding", "gzip");
  res.send(gzipSync(body, { level: 1 }));
};

const configuredBase = (value: string | undefined): string | undefined => {
  const raw = value?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return undefined;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
};

/** The request's own host, never a forwarded host or a caller-supplied return address.
 *  A proxy that terminates TLS hands us plain HTTP for the same host. It says so in
 *  X-Forwarded-Proto, which a TV client's requests carry too, and a browser page served over
 *  HTTPS on exactly that host says so in its Origin; either raises the scheme to HTTPS. It is
 *  never lowered, and a different host is never taken from either header. Like the session
 *  cookie's Secure flag, the forwarded scheme is taken from any peer: it only changes the
 *  addresses answered to the request that named it. */
export const requestBase = (req: express.Request): string | undefined => {
  const host = req.get("host");
  if (!host || !ADDON_HOST.test(host)) return undefined;
  const forwardedProto = req.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const protocol = req.protocol === "https"
    || (req.socket as { encrypted?: boolean } | undefined)?.encrypted
    || forwardedProto === "https" ? "https" : "http";
  try {
    const url = new URL(`${protocol}://${host}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return undefined;
    if (url.protocol === "http:") {
      const secure = new URL(`https://${host}`);
      if (req.get("origin") === secure.origin) return secure.origin;
    }
    return url.origin;
  } catch {
    return undefined;
  }
};

/** A configured public address wins; otherwise the TV used the request host to reach us. */
export const addonBaseUrl = (req: express.Request, configured = process.env.PUBLIC_URL): string | undefined =>
  configuredBase(configured) ?? requestBase(req);

const mutationRequest: express.RequestHandler = (req, _res, next) => {
  const fetchSite = req.get("sec-fetch-site");
  if (fetchSite !== undefined && fetchSite !== "same-origin") return next(new ForbiddenError());
  const origin = req.get("origin");
  if (origin !== undefined) {
    const configured = configuredBase(process.env.PUBLIC_URL);
    const allowed = new Set([
      configured ? new URL(configured).origin : "",
      requestBase(req) ?? "",
    ].filter(Boolean));
    if (!allowed.has(origin)) return next(new ForbiddenError());
  }
  const json = /^application\/json(?:\s*;|$)/i.test(req.get("content-type") ?? "");
  const intent = req.get("x-tv-addon-intent") === "manage";
  if (!json && !intent) {
    return next(new AppError("The request was not understood.", "err.invalidRequest", 415));
  }
  next();
};

const targetChildId = (req: express.Request): string | undefined => {
  const values = [req.query.childId, (req.body as { childId?: unknown } | undefined)?.childId]
    .filter((value) => value !== undefined);
  if (values.length === 0) return undefined;
  if (values.some((value) => typeof value !== "string" || !USER_ID.test(value))) {
    throw new AppError("The request was not understood.", "err.invalidRequest", 400);
  }
  if (new Set(values).size > 1) throw new AppError("The request was not understood.", "err.invalidRequest", 400);
  return values[0] as string;
};

const actorRequired = (user: UserRecord | undefined): UserRecord => {
  if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
  return user;
};

const subjectFor = (users: UserRecord[], actor: UserRecord, childId: string | undefined): UserRecord => {
  const subject = childId ? findUserById(users, childId) : actor;
  if (!subject || subject.disabled || subject.mustChangePassword || actor.disabled || actor.mustChangePassword || actor.child) {
    throw new ForbiddenError();
  }
  if (subject.id !== actor.id && (actor.role !== "admin" || !subject.child)) throw new ForbiddenError();
  return subject;
};

const liveActor = (
  state: { users?: UserRecord[]; settings: Parameters<typeof twoFactorSetupRequired>[1] },
  actor: UserRecord,
): UserRecord => {
  const current = findUserById(state.users ?? [], actor.id);
  if (!current || current.secret !== actor.secret || current.disabled || current.mustChangePassword || current.child) {
    throw new ForbiddenError();
  }
  if (twoFactorSetupRequired(current, state.settings)) {
    throw new AppError("Set up two-factor sign-in before continuing.", "err.twoFactorSetupRequired", 403);
  }
  return current;
};

const currentTarget = (deps: TvAddonDeps, actor: UserRecord, childId: string | undefined): UserRecord => {
  const live = liveActor({ users: deps.store.users(), settings: deps.store.settings() }, actor);
  return subjectFor(deps.store.users(), live, childId);
};

const installationUser = (
  deps: TvAddonDeps,
  owner: ResourceOwner,
): UserRecord | undefined => {
  const user = findUserById(deps.store.users(), owner.userId);
  if (!user || addonInstallationSid(user) !== owner.sid) return undefined;
  return user;
};

const eligibleInstallationAccount = (deps: TvAddonDeps, owner: ResourceOwner): UserRecord | undefined => {
  const user = installationUser(deps, owner);
  return readAddonInstallationAccount(deps.store, user);
};

const installationAccount = (
  deps: TvAddonDeps,
  owner: ResourceOwner,
  libraryId: string,
): UserRecord | undefined => {
  const user = installationUser(deps, owner);
  if (!user) return undefined;
  return readAddonInstallationAccount(deps.store, user, { libraryId });
};

const remoteAccount = (
  deps: TvAddonDeps,
  owner: ResourceOwner,
  addonKey: string,
): UserRecord | undefined => {
  const user = installationUser(deps, owner);
  return user ? readAddonInstallationAccount(deps.store, user, { addonKey }) : undefined;
};

const readableCopy = (
  deps: TvAddonDeps,
  owner: ResourceOwner,
  key: string,
  libraryId: string,
): UserRecord | undefined => {
  const user = installationAccount(deps, owner, libraryId);
  if (!user) return undefined;
  const parsed = parseLibraryPath(key);
  if (!parsed || parsed.libraryId !== libraryId) return undefined;
  const library = libraryFor(deps.store.libraries(), libraryId);
  const viewer: Viewer = { id: user.id, role: user.role };
  if (!library || !library.enabled || !libraryVisible(library, viewer) || deps.nestedHidden(library, parsed.relative, viewer)) return undefined;
  return user;
};

const safeName = (value: string | undefined, key: string): string | undefined => {
  if (!value) return undefined;
  return safeSourceText(value, {
    url: `file://${key}`,
    behaviorHints: { filename: value },
  });
};

const ALL_GENRE_TEXTS: ReadonlySet<string> = new Set(UI_LANGUAGES.map((language) => uiText("tvAddon.allGenres", language)));

const ADDON_DESCRIPTION = "Local films and episodes, and the sources of your addons, from Stremio Offline.";

interface TvManifestCatalog {
  type: string;
  id: string;
  name: string;
  extra: TvCatalogExtra[];
}

const manifestCatalogs = (libraries: LibraryRecord[], allGenres: string): TvManifestCatalog[] => libraries.flatMap((library) => {
  const types = library.type === "mixed" ? ["movie", "series"] as const : [library.type] as const;
  return types.map((type) => ({
    type,
    id: `lib.${library.id}.${type}`,
    name: library.name,
    extra: [
      { name: "genre", isRequired: true, options: [allGenres] },
      { name: "skip" },
    ],
  }));
});

const REMOTE_LIBRARY_TYPES: Record<RemoteLibraryType, readonly ("movie" | "series")[]> = {
  movie: ["movie"],
  series: ["series"],
  mixed: ["movie", "series"],
};

const remoteManifestCatalogs = (
  libraries: RemoteLibraryRecord[],
  connections: MediaConnectionRecord[],
  viewer: Viewer,
  allGenres: string,
): TvManifestCatalog[] => libraries
  .filter((library) => remoteLibraryVisibleTo(connections, library, viewer))
  .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
  .flatMap((library) => {
    const connection = connections.find((candidate) => candidate.id === library.connectionId);
    const name = safeSourceText(library.name, {
      url: connection?.baseUrl,
      behaviorHints: { filename: library.name },
    }) ?? library.name;
    return REMOTE_LIBRARY_TYPES[library.type].map((type) => ({
      type,
      id: `rem.${library.id}.${type}`,
      name,
      extra: [
        { name: "genre", isRequired: true, options: [allGenres] },
        { name: "skip" },
      ],
    }));
  });

const b64 = (value: string) => Buffer.from(value).toString("base64url");
/** Home artwork's path segment and signing key. No addon key encodes to "home" (those bytes
 *  are not UTF-8), and no addon key contains a NUL, so neither can stand in for an addon. */
const HOME_ART_SOURCE = "home";
const HOME_ART_KEY = "\0home";

interface TvCatalogExtra {
  name: string;
  isRequired?: boolean;
  options?: string[];
}

const TV_EXTRAS = ["search", "genre", "skip"] as const;

/** The extras a TV row offers, read the way the rest of the server reads a catalogue: the
 *  current `extra` list and the older `extraSupported` / `extraRequired` / `genres` spelling.
 *  A catalogue that requires anything a TV cannot send is no row at all (`undefined`). */
const catalogueExtras = (definition: CatalogDefinition): TvCatalogExtra[] | undefined => {
  const required = new Set(requiredExtras(definition));
  if ([...required].some((name) => !(TV_EXTRAS as readonly string[]).includes(name))) return undefined;
  const genreOptions = (definition.extra?.find((entry) => entry.name === "genre")?.options ?? definition.genres ?? [])
    .filter((option): option is string => typeof option === "string").slice(0, 400);
  // In the addon's own order where it lists them; the older spelling has no order to keep.
  const declaredOrder = [...(definition.extra ?? []).map((entry) => entry.name), ...TV_EXTRAS];
  return TV_EXTRAS.filter((name) => declaresExtra(definition, name) || (name === "genre" && Array.isArray(definition.genres)))
    .sort((left, right) => declaredOrder.indexOf(left) - declaredOrder.indexOf(right))
    .map((name) => ({
      name,
      ...(required.has(name) ? { isRequired: true } : {}),
      ...(name === "genre" && genreOptions.length ? { options: genreOptions } : {}),
    }));
};

const mirroredCatalogue = (addon: AddonRecord, definition: CatalogDefinition) => {
  const extra = catalogueExtras(definition);
  return extra ? {
    type: definition.type,
    id: `ad.${b64(addon.key)}.${b64(definition.id)}`,
    name: `${addon.manifest.name} – ${definition.name ?? definition.id}`,
    extra,
  } : undefined;
};

const discoverExtras = (definition: CatalogDefinition, extras: TvCatalogExtra[], allGenres: string): TvCatalogExtra[] => {
  if (requiredExtras(definition).includes("genre")) return extras;
  const options = extras.find((entry) => entry.name === "genre")?.options ?? [];
  const genreOptions = [allGenres, ...options.filter((option) => !ALL_GENRE_TEXTS.has(option))].slice(0, 400);
  // Paging only where the addon offers it: one that ignores `skip` would answer page one again.
  return [
    { name: "genre", isRequired: true, options: genreOptions },
    ...(extras.some((entry) => entry.name === "skip") ? [{ name: "skip" }] : []),
  ];
};

/** A catalogue pinned to Home is drawn the way the web draws it: anything it requires is
 *  filled with the web's default (`homeCatalogExtras`), so on the TV it is optional and the
 *  row stays on the board. A required search has no default and stays required. */
const homeFeedExtras = (definition: CatalogDefinition, extras: TvCatalogExtra[]): TvCatalogExtra[] => {
  const defaults = homeCatalogExtras(definition);
  return extras.map((entry) => entry.isRequired && entry.name !== "search" && defaults[entry.name] !== undefined
    ? (({ isRequired: _required, ...rest }) => rest)(entry)
    : entry);
};

const collectMetaPrefixes = (addon: AddonRecord, prefixes: Set<string>) => {
  for (const resource of addon.manifest.resources ?? []) {
    // A meta resource without its own prefixes inherits the manifest's, as `supports` reads it.
    const declared = resource === "meta"
      ? addon.manifest.idPrefixes
      : typeof resource !== "string" && resource.name === "meta" ? resource.idPrefixes ?? addon.manifest.idPrefixes : undefined;
    for (const prefix of declared ?? []) {
      if (prefix !== "tt" && /^[a-z][a-z0-9_-]{0,30}:?$/i.test(prefix)) prefixes.add(prefix);
    }
  }
};

const mirrorMetadata = (addons: AddonRecord[]) => {
  const types = new Set(["movie", "series"]);
  const prefixes = new Set<string>();
  for (const addon of addons) collectMetaPrefixes(addon, prefixes);
  return { types: [...types], prefixes: [...prefixes].sort() };
};

const mirrorFacts = (addons: AddonRecord[]) => {
  const catalogs: Array<{ type: string; id: string; name: string; extra: TvCatalogExtra[] }> = [];
  const metadata = mirrorMetadata(addons);
  const types = new Set(metadata.types);
  for (const addon of addons) {
    for (const definition of addon.manifest.catalogs ?? []) {
      const row = mirroredCatalogue(addon, definition);
      if (!row) continue;
      catalogs.push(row);
      types.add(definition.type);
    }
  }
  return { catalogs, types: [...types], prefixes: metadata.prefixes };
};

const metaPrefixesOf = (addons: AddonRecord[]): string[] => {
  const prefixes = new Set<string>();
  for (const addon of addons) collectMetaPrefixes(addon, prefixes);
  return [...prefixes].sort();
};

/**
 * The version follows the app's own, so a release tag and what Stremio shows under the addon
 * cannot drift apart. The logo is the app's PNG icon (some clients fetch it server-side and do
 * not draw an SVG), addressed through the URL the TV actually reached us on.
 */
const manifestFor = (catalogs: TvManifestCatalog[], addons: AddonRecord[], base: string | undefined) => {
  const mirror = mirrorMetadata(addons);
  const metaIdPrefixes = [...new Set(["soff:", "soffr:", ...mirror.prefixes])];
  const idPrefixes = [...new Set(["tt", ...metaIdPrefixes])];
  // A media-server title keeps its position on its own server, which the link does not write to.
  const playerIdPrefixes = idPrefixes.filter((prefix) => prefix !== "soffr:");
  return {
    id: "community.stremio-offline.local",
    version: build.version,
    name: "Stremio Offline",
    description: ADDON_DESCRIPTION,
    ...(base ? { logo: `${base}/icon-512.png` } : {}),
    resources: [
      "catalog",
      { name: "meta", types: mirror.types, idPrefixes: metaIdPrefixes },
      { name: "stream", types: ["movie", "series"], idPrefixes: idPrefixes },
      { name: "player", types: ["movie", "series"], idPrefixes: playerIdPrefixes },
    ],
    types: mirror.types,
    catalogs,
    idPrefixes,
    behaviorHints: { configurable: false },
  };
};

const titleHash = (key: string) =>
  createHash("sha256").update(`stremio-offline/tv-title\0${key}`).digest("base64url").slice(0, 22);

const imageSignature = (user: UserRecord, h: string, role: "poster" | "background"): string | undefined => {
  const sid = addonInstallationSid(user);
  if (!sid) return undefined;
  return createHmac("sha256", user.secret).update(`${sid}\0${h}\0${role}`).digest("base64url").slice(0, 32);
};

/** Bound to the installation, the picture and the addon it came from: losing that addon ends
 *  the picture too. */
const artSignature = (user: UserRecord, addonKey: string, id: string): string | undefined => {
  const sid = addonInstallationSid(user);
  if (!sid) return undefined;
  return createHmac("sha256", user.secret).update(`${sid}\0art\0${addonKey}\0${id}`).digest("base64url").slice(0, 32);
};

const remoteArtSignature = (
  user: UserRecord,
  libraryId: string,
  itemId: string,
  role: "poster" | "background",
): string | undefined => {
  const sid = addonInstallationSid(user);
  if (!sid) return undefined;
  return createHmac("sha256", user.secret)
    .update(`${sid}\0rart\0${libraryId}\0${itemId}\0${role}`)
    .digest("base64url")
    .slice(0, 32);
};

const remoteArtUrl = (
  base: string,
  user: UserRecord,
  libraryId: string,
  itemId: string,
  role: "poster" | "background",
): string | undefined => {
  const signature = remoteArtSignature(user, libraryId, itemId, role);
  return signature
    ? `${base}/tv-addon/rart/${user.id}/${b64(libraryId)}/${encodeURIComponent(itemId)}/${role}/${signature}?c=2`
    : undefined;
};

const ifNoneMatchMatches = (header: string | undefined, etag: string): boolean =>
  header?.split(",").some((entry) => {
    const value = entry.trim();
    return value === "*" || value === etag || value === `W/${etag}`;
  }) === true;

type RemoteEpisodeVideo = {
  id: string;
  title: string;
  season: number;
  episode: number;
  released?: string;
  overview?: string;
  thumbnail?: string;
};

interface RemoteItemId {
  libraryId: string;
  itemId: string;
}

const parseRemoteItemId = (value: string): RemoteItemId | undefined => {
  const match = ADDON_REMOTE_ITEM.exec(value);
  if (!match) return undefined;
  try {
    const libraryId = Buffer.from(match[1]!, "base64url").toString();
    if (!/^rlib_[0-9a-f]{32}$/.test(libraryId)) return undefined;
    return { libraryId, itemId: requestItemId(match[2]) };
  } catch {
    return undefined;
  }
};

const remoteItemId = (libraryId: string, itemId: string): string => `soffr:${b64(libraryId)}.${itemId}`;

interface RemoteAccessSnapshot {
  userId: string;
  installationSid: string;
  permissionsVersion: number;
  libraryId: string;
  connectionId: string;
  generation: number;
  secretRef: string;
}

const remoteAccessSnapshot = (
  deps: TvAddonDeps,
  user: UserRecord,
  libraryId: string,
): RemoteAccessSnapshot | undefined => {
  const installationSid = addonInstallationSid(user);
  const connections = deps.store.mediaConnections();
  const library = deps.store.remoteLibraries().find((candidate) => candidate.id === libraryId);
  if (!installationSid || !library || !remoteLibraryVisibleTo(connections, library, { id: user.id, role: user.role })) return undefined;
  const connection = connections.find((candidate) => candidate.id === library.connectionId);
  if (!connection?.secretRef) return undefined;
  return {
    userId: user.id,
    installationSid,
    permissionsVersion: user.permissionsVersion,
    libraryId,
    connectionId: connection.id,
    generation: connection.generation,
    secretRef: connection.secretRef,
  };
};

const remoteAccessCurrent = (deps: TvAddonDeps, snapshot: RemoteAccessSnapshot): UserRecord | undefined => {
  const user = findUserById(deps.store.users(), snapshot.userId);
  if (!user || addonInstallationSid(user) !== snapshot.installationSid
    || user.permissionsVersion !== snapshot.permissionsVersion
    || !readAddonInstallationAccount(deps.store, user)) return undefined;
  const connections = deps.store.mediaConnections();
  const library = deps.store.remoteLibraries().find((candidate) => candidate.id === snapshot.libraryId);
  const connection = library ? connections.find((candidate) => candidate.id === library.connectionId) : undefined;
  if (!library || !connection || connection.id !== snapshot.connectionId
    || connection.generation !== snapshot.generation || connection.secretRef !== snapshot.secretRef
    || !remoteLibraryVisibleTo(connections, library, { id: user.id, role: user.role })) return undefined;
  return user;
};

const sameSignature = (actual: string, expected: string | undefined): boolean => {
  if (!expected || actual.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
};

const foldSearch = (value: string) =>
  value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("cs");

export function registerTvAddonRoutes(app: express.Application, deps: TvAddonDeps): void {
  const {
    store, currentUser, libraryTarget, localCopies, libraryTitles, titleFiles, titleArtwork, imdbOfTmdb,
    trackMedia, tickets, stopOwnedPlayback, libraryKey, authorityOf,
  } = deps;
  const orderSource = storeOrderSource(store);
  const lookups = deps.lookups ?? new AddonLookupLimiter();
  const sourceLookups = deps.sourceLookups ?? new AddonLookupLimiter(Date.now, ADDON_SOURCE_LOOKUP_LIMIT);
  const playerEvents = deps.playerEvents ?? new AddonLookupLimiter(Date.now, ADDON_PLAYER_EVENT_LIMIT);
  const remoteArtLookups = deps.remoteArtLookups ?? new AddonLookupLimiter(Date.now, REMOTE_ART_LIMIT);
  const remotePageCursors = deps.remotePageCursors ?? new RemotePageCursors();
  const remoteTitleHints = deps.remoteTitleHints
    ?? new RemotePageCursors(Date.now, REMOTE_TITLE_HINT_LIMIT, ADDON_TICKET_TTL_MS);
  const titleHintKey = (sid: string, libraryId: string, type: string, imdb: string) =>
    `${sid}\0${libraryId}\0${type}\0${imdb}`;
  const mediaServerTv = deps.mediaServerTv;
  const loadRemoteStreams = deps.remoteStreams
    ?? ((addons, type, id, signal, withinMs) => addonStreams(addons, type, id, undefined, true, signal, withinMs));
  const titleCache = new Map<string, {
    expiresAt: number;
    titles: Promise<AddonLibraryTitle[]>;
  }>();

  const mirroredAddons = (install: UserRecord): AddonRecord[] => {
    if (install.child && !install.catalogue) return [];
    const viewer: Viewer = { id: install.id, role: install.role };
    return orderedForUser(
      allowedAddons(store.addons(), viewer),
      orderFor(install, "streams", orderSource),
    ).filter((addon) => addon.enabled && addon.role !== "source"
      && !isTvAddonUrl(addon.manifestUrl)
      && Boolean(readAddonInstallationAccount(store, install, { addonKey: addon.key })));
  };
  const catalogAddons = (install: UserRecord): AddonRecord[] =>
    orderedForUser(mirroredAddons(install), orderFor(install, "catalogs", orderSource));

  const metaPrefixes = (install: UserRecord) => metaPrefixesOf(mirroredAddons(install));
  /** What a Home row was built with: the account's rights (role and child flags move
   *  `permissionsVersion`), the addons it may use and the libraries it may see. A row built
   *  under one and answered under another is dropped, whichever grant moved. */
  const accessPrint = (user: UserRecord) => JSON.stringify([
    user.role,
    user.permissionsVersion,
    mirroredAddons(user).map((addon) => providerPrint(addon)),
    catalogLibraries({ id: user.id, role: user.role }).map((library) => library.id),
  ]);

  // Matched the way the rest of the server matches an addon's ids: by `startsWith`, so a
  // prefix `abc` covers `abc123` and `abc:123` alike.
  const isAddonMetaId = (id: string, prefixes: string[]): boolean =>
    id.length <= 300 && !id.includes("/") && prefixes.some((prefix) => id.startsWith(prefix));

  /** The mirrored addon a title's id belongs to: the first, in the account's order, whose meta
   *  resource serves it. Its artwork is tied to that addon. */
  const ownerOfId = (addons: AddonRecord[], type: string, id: string): AddonRecord | undefined =>
    addons.find((addon) => supports(addon, "meta", type, id) && metaPrefixesOf([addon]).some((prefix) => id.startsWith(prefix)));

  /** One provider as the answer depends on it: switching it off, changing its role or
   *  refreshing its manifest makes it a different provider. */
  const providerPrint = (addon: AddonRecord) => `${addon.key}@${addon.enabled ? "" : "off:"}${addonIdentity(addon)}`;

  /** Who the merged metadata is read from: any change while it is read voids the answer. */
  const providerSet = (install: UserRecord): string => [
    install.child && !install.catalogue ? "child" : "",
    ...allowedAddons(store.addons(), { id: install.id, role: install.role }).map(providerPrint),
    "|",
    ...mirroredAddons(install).map((addon) => addon.key),
  ].join(",");

  const tvMeta = (item: MetaItem, base: string, user: UserRecord, addonKey: string | undefined, detail: boolean): MetaItem => {
    // Always through the NAS: a TV talks to nobody else, whatever the web's secure mode says.
    const source = deps.images.rewriteMeta(item, detail, true) as MetaItem & Record<string, unknown>;
    const artwork = (value: unknown): string | undefined => {
      if (typeof value !== "string" || addonKey === undefined || !value.startsWith("/api/image/")) return undefined;
      const id = value.slice("/api/image/".length).split("?", 1)[0]!;
      const signature = artSignature(user, addonKey, id);
      return signature ? `${base}/tv-addon/art/${user.id}/${b64(addonKey)}/${id}/${signature}` : undefined;
    };
    const result: Record<string, unknown> = {
      id: source.id,
      type: source.type,
      name: source.name,
    };
    for (const key of [
      "posterShape", "description", "releaseInfo", "released", "year", "genres", "imdbRating",
      "runtime", "country", "director",
    ]) {
      if (key in source && source[key] !== undefined) result[key] = source[key];
    }
    for (const key of ["poster", "background", "logo"]) {
      const value = artwork(source[key]);
      if (value) result[key] = value;
    }
    if (Array.isArray(source.cast)) result.cast = source.cast.filter((member): member is string => typeof member === "string");
    if (Array.isArray(source.videos)) {
      result.videos = source.videos.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const video = entry as Record<string, unknown>;
        const reduced: Record<string, unknown> = {};
        for (const [key, ...names] of [
          ["id", "id"], ["title", "title", "name"], ["released", "released"], ["overview", "overview", "description"],
        ] as const) {
          const value = names.map((name) => video[name]).find((entry) => typeof entry === "string" || typeof entry === "number");
          if (value !== undefined) reduced[key] = String(value);
        }
        for (const [key, ...names] of [["season", "season"], ["episode", "episode", "number"]] as const) {
          const value = names.map((name) => video[name]).find((entry) => typeof entry === "number"
            || (typeof entry === "string" && /^\d{1,6}$/.test(entry)));
          if (value !== undefined) reduced[key] = Number(value);
        }
        const thumbnail = artwork(video.thumbnail);
        if (thumbnail) reduced.thumbnail = thumbnail;
        return [reduced];
      });
    }
    const defaultVideoId = (source.behaviorHints as { defaultVideoId?: unknown } | undefined)?.defaultVideoId;
    if (typeof defaultVideoId === "string" && (defaultVideoId === source.id
      || (result.videos as Array<{ id?: unknown }> | undefined)?.some((video) => video.id === defaultVideoId))) {
      result.behaviorHints = { defaultVideoId };
    }
    return result as MetaItem;
  };

  const titlesFor = (viewer: Viewer): Promise<AddonLibraryTitle[]> => {
    const now = Date.now();
    // A role change alters which libraries the listing walks, so it is part of the key.
    const cacheKey = `${viewer.id}\0${viewer.role}`;
    const current = titleCache.get(cacheKey);
    if (current && current.expiresAt > now) return current.titles;
    if (current) titleCache.delete(cacheKey);
    while (titleCache.size >= ADDON_TITLE_CACHE_LIMIT) {
      const oldest = titleCache.keys().next().value;
      if (oldest === undefined) break;
      titleCache.delete(oldest);
    }
    const entry = {
      expiresAt: now + ADDON_TITLE_CACHE_MS,
      titles: libraryTitles(viewer),
    };
    titleCache.set(cacheKey, entry);
    entry.titles.catch(() => {
      if (titleCache.get(cacheKey) === entry) titleCache.delete(cacheKey);
    });
    return entry.titles;
  };

  const hiddenTest = deps.nestedHiddenTest
    ?? ((library: LibraryRecord, viewer: Viewer) => (relative: string) => deps.nestedHidden(library, relative, viewer));

  /** One visibility check for a whole listing: library access and the nested carve-outs are
   *  worked out once per library rather than once per title. */
  const visibility = (viewer: Viewer) => {
    const libraries = store.libraries();
    const perLibrary = new Map<string, ((relative: string) => boolean) | undefined>();
    return (entry: { key: string; libraryId: string }): boolean => {
      const parsed = parseLibraryPath(entry.key);
      if (!parsed || parsed.libraryId !== entry.libraryId) return false;
      let hidden = perLibrary.get(entry.libraryId);
      if (!perLibrary.has(entry.libraryId)) {
        const library = libraryFor(libraries, entry.libraryId);
        hidden = library && library.enabled && libraryVisible(library, viewer) ? hiddenTest(library, viewer) : undefined;
        perLibrary.set(entry.libraryId, hidden);
      }
      return Boolean(hidden && !hidden(parsed.relative));
    };
  };

  const titleVisible = (title: AddonLibraryTitle, viewer: Viewer): boolean => visibility(viewer)(title);

  const titleId = (title: AddonLibraryTitle): string => {
    if (title.catalogId && /^tt\d+$/.test(title.catalogId)) return title.catalogId;
    const tmdb = title.catalogId ? /^tmdb:(\d+)$/.exec(title.catalogId) : null;
    const imdb = tmdb ? imdbOfTmdb(title.kind, Number(tmdb[1])) : undefined;
    return imdb ?? `soff:${titleHash(title.key)}`;
  };

  const imageUrl = (
    base: string,
    user: UserRecord,
    title: AddonLibraryTitle,
    role: "poster" | "background",
  ): string | undefined => {
    const h = titleHash(title.key);
    const signature = imageSignature(user, h, role);
    return signature ? `${base}/tv-addon/image/${user.id}/${h}/${role}/${signature}.jpg` : undefined;
  };

  // Posters of one row arrive as a burst of image requests, each naming its title by hash:
  // index each cached listing once instead of hashing every title per request.
  const hashIndex = new WeakMap<AddonLibraryTitle[], Map<string, AddonLibraryTitle[]>>();
  const titlesByHash = async (viewer: Viewer, h: string): Promise<AddonLibraryTitle[]> => {
    const titles = await titlesFor(viewer);
    let index = hashIndex.get(titles);
    if (!index) {
      index = new Map();
      for (const title of titles) {
        const key = titleHash(title.key);
        const list = index.get(key);
        if (list) list.push(title); else index.set(key, [title]);
      }
      hashIndex.set(titles, index);
    }
    return (index.get(h) ?? []).filter(visibility(viewer));
  };

  /** What a catalogue page sorts and searches by, worked out once per cached listing. */
  interface PreparedTitle { title: AddonLibraryTitle; id: string; name: string; label: string }
  const preparedIndex = new WeakMap<AddonLibraryTitle[], PreparedTitle[]>();
  /** The same listing keyed by title unit, built once per listing and shared by every Home row. */
  const keyedIndex = new WeakMap<AddonLibraryTitle[], Map<string, PreparedTitle>>();
  const titlesByKey = (titles: AddonLibraryTitle[]): Map<string, PreparedTitle> => {
    let index = keyedIndex.get(titles);
    if (!index) {
      index = new Map(prepared(titles).map((row) => [row.title.key, row]));
      keyedIndex.set(titles, index);
    }
    return index;
  };
  const prepared = (titles: AddonLibraryTitle[]): PreparedTitle[] => {
    let rows = preparedIndex.get(titles);
    if (!rows) {
      rows = titles.map((title) => ({
        title,
        id: titleId(title),
        name: foldSearch(title.name),
        label: foldSearch(title.label),
      })).sort((left, right) => left.name.localeCompare(right.name, "cs")
        || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
      preparedIndex.set(titles, rows);
    }
    return rows;
  };

  const resolveSoff = async (
    viewer: Viewer,
    h: string,
    kind: "movie" | "series",
  ): Promise<AddonLibraryTitle | undefined> =>
    (await titlesByHash(viewer, h)).find((title) => title.kind === kind);

  const catalogLibraries = (viewer: Viewer) => visibleLibraries(store.libraries(), viewer)
    .filter((library) => library.enabled);

  /** Text a media server wrote (names, overviews, episode titles, version labels): the
   *  connection's address and any long part of its path never reach the TV, whatever the
   *  provider's metadata holds. */
  const providerText = (value: string | undefined, library: Pick<RemoteLibraryRecord, "connectionId">): string | undefined => {
    if (!value) return undefined;
    const connection = store.mediaConnections().find((candidate) => candidate.id === library.connectionId);
    return safeSourceText(value, { url: connection?.baseUrl, behaviorHints: { filename: "" } }) || undefined;
  };

  const remoteCatalogueMeta = (
    base: string,
    user: UserRecord,
    library: RemoteLibraryRecord,
    item: PublicRemoteItem,
    type: "movie" | "series",
  ): MetaItem | undefined => {
    if (item.type !== type) return undefined;
    let itemId: string;
    try {
      itemId = requestItemId(item.id);
    } catch {
      return undefined;
    }
    const imdb = item.providerIds.imdb;
    const id = typeof imdb === "string" && /^tt\d{1,10}$/.test(imdb) ? imdb : remoteItemId(library.id, itemId);
    const poster = item.poster === undefined ? undefined : remoteArtUrl(base, user, library.id, itemId, "poster");
    const name = providerText(item.name, library);
    const description = providerText(item.overview, library);
    if (!name) return undefined;
    return {
      id,
      type,
      name,
      ...(poster ? { poster, posterShape: "poster" } : {}),
      ...(item.year === undefined ? {} : { releaseInfo: String(item.year) }),
      ...(description ? { description } : {}),
    };
  };

  const remoteDetailMeta = (
    base: string,
    user: UserRecord,
    library: RemoteLibraryRecord,
    item: PublicRemoteItem,
    type: "movie" | "series",
    videos: RemoteEpisodeVideo[],
  ): MetaItem => {
    const poster = remoteArtUrl(base, user, library.id, item.id, "poster");
    const background = remoteArtUrl(base, user, library.id, item.id, "background");
    return {
      id: remoteItemId(library.id, item.id),
      type,
      name: providerText(item.name, library) ?? "",
      ...(poster ? { poster, posterShape: "poster" } : {}),
      ...(background ? { background } : {}),
      ...(item.year === undefined ? {} : { releaseInfo: String(item.year) }),
      ...(providerText(item.overview, library) ? { description: providerText(item.overview, library) } : {}),
      ...(type === "series" ? { videos } : {}),
    };
  };

  const catalogsForInstall = (req: express.Request, install: UserRecord): TvManifestCatalog[] => {
    const homeOrder = deps.home.order(req);
    const language = deps.languageOf(install.id);
    const allGenres = uiText("tvAddon.allGenres", language);
    const addons = catalogAddons(install);
    const mirrorRows: Array<{ addon: AddonRecord; definition: CatalogDefinition; catalog: TvManifestCatalog }> = [];
    for (const addon of addons) {
      for (const definition of addon.manifest.catalogs ?? []) {
        const catalog = mirroredCatalogue(addon, definition);
        if (catalog) mirrorRows.push({ addon, definition, catalog });
      }
    }
    const byFeed = new Map(mirrorRows.map((entry) => [
      `${entry.addon.key}\0${entry.definition.type}\0${entry.definition.id}`,
      entry.catalog,
    ]));
    const published = new Set<string>();
    const homeRows: TvManifestCatalog[] = [];
    for (const entry of homeOrder) {
      if (entry.id === "resume" || entry.id === "confirm") continue;
      if (entry.kind === "feed") {
        const feed = entry.feed;
        const catalog = feed ? byFeed.get(`${feed.addonKey}\0${feed.type}\0${feed.catalogId}`) : undefined;
        const definition = catalog
          ? mirrorRows.find((row) => row.catalog.id === catalog.id)?.definition
          : undefined;
        if (!catalog || !definition) continue;
        homeRows.push({ ...catalog, extra: homeFeedExtras(definition, catalog.extra) });
        published.add(catalog.id);
        continue;
      }
      const name = entry.kind === "builtin"
        ? uiText(HOME_BUILTIN_LABELS[entry.id as BuiltinHomeRowId], language)
        : entry.title;
      if (!name) continue;
      homeRows.push({
        type: "movie",
        id: `home.${b64(entry.id)}`,
        name,
        extra: [{ name: "skip" }],
      });
    }

    const libraryCatalogs = [
      ...manifestCatalogs(catalogLibraries({ id: install.id, role: install.role }), allGenres),
      ...remoteManifestCatalogs(
        store.remoteLibraries(),
        store.mediaConnections(),
        { id: install.id, role: install.role },
        allGenres,
      ),
    ];
    const discover: Array<{ catalog: TvManifestCatalog; searchable: boolean; discover?: false }> = [
      ...libraryCatalogs
        .filter((catalog) => !published.has(catalog.id))
        .map((catalog) => ({ catalog, searchable: true })),
      ...mirrorRows.flatMap(({ definition, catalog }) => {
        if (published.has(catalog.id)) return [];
        // A catalogue that answers only a search has nothing to browse: it lives in search alone.
        if (requiredExtras(definition).includes("search")) {
          return [{ catalog, searchable: true, discover: false }];
        }
        return [{
          catalog: { ...catalog, extra: discoverExtras(definition, catalog.extra, allGenres) },
          // A search request carries nothing else, so a catalogue that requires more is not searchable.
          searchable: catalogueExtras(definition)?.some((extra) => extra.name === "search") === true
            && requiredExtras(definition).every((name) => name === "search"),
        }];
      }),
    ];
    return [
      ...homeRows,
      ...discover.filter((entry) => entry.discover !== false).map((entry) => entry.catalog),
      ...discover.filter((entry) => entry.searchable).map(({ catalog }) => ({
        ...catalog,
        id: `find.${catalog.id}`,
        extra: [
          { name: "search", isRequired: true },
          ...(catalog.extra.some((entry) => entry.name === "skip") ? [{ name: "skip" }] : []),
        ],
      })),
    ];
  };

  const homeRowMetas = async (
    req: express.Request,
    install: UserRecord,
    base: string,
    cards: HomeCard[],
  ): Promise<Array<{ meta: MetaItem; libraryKey?: string; remoteLibraryIds?: string[] }>> => {
    const installationSid = addonInstallationSid(install);
    const viewer: Viewer = { id: install.id, role: install.role };
    // Only a row with library cards needs the listing.
    const needsTitles = cards.some((card) => card.kind === "favorite" || card.kind === "tonight"
      || card.kind === "recent" || card.kind === "completed" || card.kind === "resume-file");
    const titleByKey = needsTitles
      ? titlesByKey(await titlesFor(viewer).catch((): AddonLibraryTitle[] => []))
      : new Map<string, PreparedTitle>();
    const visible = visibility(viewer);
    const prefixes = metaPrefixes(install);
    const idAllowed = (id: string): boolean =>
      /^tt\d+$/.test(id)
      || (id.startsWith("soff:") && id.length <= 300 && !id.includes("/"))
      || parseRemoteItemId(id) !== undefined
      || isAddonMetaId(id, prefixes);
    const titleForPath = (path: string): PreparedTitle | undefined => {
      let key: string | undefined;
      try {
        key = libraryKey(path);
      } catch {
        return undefined;
      }
      const parsed = key ? parseLibraryPath(key) : undefined;
      if (!key || !parsed) return undefined;
      let relative = parsed.relative;
      for (;;) {
        const title = titleByKey.get(libraryPath(parsed.libraryId, relative));
        if (title) return title;
        if (!relative) return undefined;
        relative = posixDir(relative);
      }
    };
    const posterForCard = (card: HomeCard): string | undefined => {
      const raw = "poster" in card ? card.poster : undefined;
      // Home leaves a remote poster as it is when secure mode is off; a TV talks only to the NAS.
      const poster = typeof raw === "string" && /^https?:\/\//i.test(raw)
        ? deps.images.rewriteMeta({ id: "home", type: "movie", name: "home", poster: raw }, false, true).poster
        : raw;
      const match = typeof poster === "string" ? /^\/api\/image\/([^/?#]+)$/.exec(poster) : null;
      if (!match) return undefined;
      const id = match[1]!;
      const signature = artSignature(install, HOME_ART_KEY, id);
      return signature ? `${base}/tv-addon/art/${install.id}/${HOME_ART_SOURCE}/${id}/${signature}` : undefined;
    };
    const libraryMeta = (title: PreparedTitle): MetaItem => {
      const poster = imageUrl(base, install, title.title, "poster");
      return {
        id: title.id,
        type: title.title.kind,
        name: title.title.name,
        ...(poster ? { poster, posterShape: "poster" } : {}),
        ...(title.title.year ? { releaseInfo: title.title.year } : {}),
        ...(title.title.description ? { description: title.title.description } : {}),
      };
    };
    const seen = new Set<string>();
    const rememberTitleHint = (
      libraryId: string,
      type: string,
      id: string,
      name: string | undefined,
    ): void => {
      if (!installationSid || !id.startsWith("tt") || !name || name.length > REMOTE_TITLE_HINT_MAX) return;
      remoteTitleHints.remember(titleHintKey(installationSid, libraryId, type, id), name);
    };
    // A list title's name was written from whatever screen added it, a media-server one
    // included, so it passes every connection's address filter.
    const connections = store.mediaConnections();
    const withoutServerAddresses = (value: string): string => connections.reduce(
      (text, connection) => safeSourceText(text, { url: connection.baseUrl, behaviorHints: { filename: "" } }) ?? "",
      value,
    );
    const metas: Array<{ meta: MetaItem; libraryKey?: string; remoteLibraryIds?: string[] }> = [];
    for (const card of cards) {
      let meta: MetaItem | undefined;
      let cardKey: string | undefined;
      let remoteLibraryIds: string[] | undefined;
      if (card.kind === "discovery" || card.kind === "favorite-catalogue" || card.kind === "list-title") {
        let name = card.name;
        if (card.kind === "list-title") {
          name = withoutServerAddresses(card.name);
          if (!name) continue;
          if (card.remote) {
            if (!remoteAccessSnapshot(deps, install, card.remote.libraryId)) continue;
            remoteLibraryIds = [card.remote.libraryId];
            rememberTitleHint(card.remote.libraryId, card.type, card.id, card.name);
          } else if (card.remoteOrigins) {
            remoteLibraryIds = card.remoteOrigins.filter((id) => remoteAccessSnapshot(deps, install, id) !== undefined);
            if (!remoteLibraryIds.length) continue;
          }
        }
        const poster = posterForCard(card);
        meta = {
          id: card.id,
          type: card.type,
          name,
          ...(poster ? { poster } : {}),
        };
      } else if (card.kind === "remote") {
        const library = store.remoteLibraries().find((entry) => entry.id === card.libraryId);
        if (!library || !remoteAccessSnapshot(deps, install, card.libraryId)) continue;
        let itemId: string;
        try {
          itemId = requestItemId(card.itemId);
        } catch {
          continue;
        }
        let type: "movie" | "series";
        let id: string;
        let ownItem = false;
        if (card.identity && /^tt\d{1,10}$/.test(card.identity.id)) {
          type = card.identity.type;
          id = card.identity.id;
        } else if (card.itemType === "movie" || card.itemType === "series") {
          type = card.itemType;
          id = remoteItemId(card.libraryId, itemId);
          ownItem = true;
        } else {
          continue;
        }
        const rawName = card.itemType === "episode" ? card.seriesName ?? card.title : card.title;
        const name = providerText(rawName, library);
        if (!name) continue;
        const poster = posterForCard(card)
          ?? (ownItem ? remoteArtUrl(base, install, card.libraryId, itemId, "poster") : undefined);
        meta = {
          id,
          type,
          name,
          ...(poster ? { poster, posterShape: "poster" } : {}),
        };
        remoteLibraryIds = [card.libraryId];
        rememberTitleHint(card.libraryId, type, id, rawName);
      } else if (card.kind === "episode") {
        const poster = posterForCard(card);
        meta = {
          id: card.metaId,
          type: card.type,
          name: card.name,
          ...(poster ? { poster } : {}),
        };
      } else if (card.kind === "favorite" || card.kind === "tonight"
        || card.kind === "recent" || card.kind === "completed" || card.kind === "resume-file") {
        // The library title draws its own poster; a bound catalogue id without one is the fallback.
        const title = titleForPath(card.path);
        try {
          cardKey = libraryKey(card.path);
        } catch {
          cardKey = undefined;
        }
        // A library card stands for a file or folder the account must still see when it leaves.
        if (!cardKey) continue;
        if (title && visible(title.title)) meta = libraryMeta(title);
        else if ((card.kind === "favorite" || card.kind === "tonight") && card.title) {
          meta = { id: card.title.id, type: card.title.type, name: card.label };
        }
      }
      if (!meta || !idAllowed(meta.id)) continue;
      const key = `${meta.type}:${meta.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      metas.push({
        meta,
        ...(cardKey ? { libraryKey: cardKey } : {}),
        ...(remoteLibraryIds ? { remoteLibraryIds } : {}),
      });
    }
    return metas;
  };

  const sendState = (res: express.Response, active: boolean, manifestUrl?: string) =>
    res.json(manifestUrl ? { active, manifestUrl } : { active });

  const targetForRequest = (req: express.Request) => {
    const actor = actorRequired(currentUser(req));
    const live = liveActor({ users: store.users(), settings: store.settings() }, actor);
    return {
      actor: live,
      subject: subjectFor(store.users(), live, targetChildId(req)),
    };
  };

  app.get("/api/tv-addon/installation", (req, res) => {
    const { subject } = targetForRequest(req);
    res.setHeader("cache-control", "private, no-store");
    sendState(res, addonInstallationActive(subject));
  });

  app.post("/api/tv-addon/installation", mutationRequest, asyncRoute(async (req, res) => {
    const actor = actorRequired(currentUser(req));
    const childId = targetChildId(req);
    const base = addonBaseUrl(req);
    if (!base) throw new AppError("The addon address is not available. Configure PUBLIC_URL.", "err.tvAddonOrigin", 409);
    let token = "";
    let previousSid: string | undefined;
    let issuedSid: string | undefined;
    await store.update((state) => {
      deps.requireAccess(req);
      const current = liveActor(state, actor);
      const subject = subjectFor(state.users ?? [], current, childId);
      previousSid = addonInstallationSid(subject);
      token = issueAddonInstallation(subject);
      issuedSid = addonInstallationSid(subject);
    });
    if (previousSid) {
      tickets.revokeInstallation(previousSid);
      await stopOwnedPlayback(previousSid);
    }
    deps.requireAccess(req);
    const subject = currentTarget(deps, actor, childId);
    if (!token || !issuedSid || addonInstallationSid(subject) !== issuedSid) throw new ForbiddenError();
    res.setHeader("cache-control", "private, no-store");
    sendState(res, true, `${base}/tv-addon/${encodeURIComponent(token)}/manifest.json`);
  }));

  // Shows the live link again without rotating it, after the signed-in account confirms its
  // password (and a code when it has two-factor sign-in on). An administrator confirms with
  // their own password to see a child's link.
  const { verifyAccount } = deps;
  const notRevealable = () =>
    new AppError("This link cannot be shown again. Rotate it to get a new one.", "err.tvAddonNotRevealable", 409);
  app.post("/api/tv-addon/installation/reveal", mutationRequest, authRequestLimiter({
    userId: (req) => currentUser(req)?.id,
  }), asyncRoute(async (req, res) => {
    const actor = actorRequired(currentUser(req));
    const childId = targetChildId(req);
    const base = addonBaseUrl(req);
    if (!base) throw new AppError("The addon address is not available. Configure PUBLIC_URL.", "err.tvAddonOrigin", 409);
    const body = req.body as { currentPassword?: unknown; code?: unknown; recoveryCode?: unknown } | undefined;
    const currentPassword = typeof body?.currentPassword === "string" ? body.currentPassword : "";
    const code = typeof body?.code === "string" ? body.code : undefined;
    const recoveryCode = typeof body?.recoveryCode === "string" ? body.recoveryCode : undefined;
    let token: string | undefined;
    await verifyAccount(actor.id, async () => {
      deps.requireAccess(req);
      const checked = liveActor({ users: store.users(), settings: store.settings() }, actor);
      if (!await verifyPassword(currentPassword, checked.passwordHash)) {
        throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
      }
      const reveal = (state: { users?: UserRecord[]; settings: Parameters<typeof twoFactorSetupRequired>[1] }) => {
        deps.requireAccess(req);
        const current = liveActor(state, actor);
        // The password checked above must still be the account's: a change in between rotates
        // the secret anyway, but the answer should not depend on that.
        if (current.passwordHash !== checked.passwordHash) throw new ForbiddenError();
        return { current, subject: subjectFor(state.users ?? [], current, childId) };
      };
      if (checked.twoFactor) {
        if (code === undefined && recoveryCode === undefined) {
          throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
        }
        await store.update((state) => {
          const { current, subject } = reveal(state);
          if (!current.twoFactor) throw new ForbiddenError();
          const matched = matchFactor(current.twoFactor, { code, recoveryCode });
          if (!matched) throw new AppError("The code is wrong.", "err.badCode", 400);
          token = revealAddonInstallation(subject);
          // Nothing to show: refuse inside the update so a one-time recovery code is not spent.
          if (!token) throw notRevealable();
          current.twoFactor = spendFactor(current.twoFactor, matched, { code, recoveryCode });
        });
      } else {
        token = revealAddonInstallation(reveal({ users: store.users(), settings: store.settings() }).subject);
      }
    });
    if (!token) throw notRevealable();
    res.setHeader("cache-control", "private, no-store");
    sendState(res, true, `${base}/tv-addon/${encodeURIComponent(token)}/manifest.json`);
  }));

  app.delete("/api/tv-addon/installation", mutationRequest, asyncRoute(async (req, res) => {
    const actor = actorRequired(currentUser(req));
    const childId = targetChildId(req);
    let previousSid: string | undefined;
    await store.update((state) => {
      deps.requireAccess(req);
      const current = liveActor(state, actor);
      const subject = subjectFor(state.users ?? [], current, childId);
      previousSid = addonInstallationSid(subject);
      if (subject.addonInstallationDigest) revokeAddonInstallation(subject);
    });
    if (previousSid) {
      tickets.revokeInstallation(previousSid);
      await stopOwnedPlayback(previousSid);
    }
    res.setHeader("cache-control", "private, no-store");
    sendState(res, false);
  }));

  app.options([
    "/tv-addon/:bearer/manifest.json",
    "/tv-addon/:bearer/catalog/:type/:catalog.json",
    "/tv-addon/:bearer/catalog/:type/:catalog/:extra.json",
    "/tv-addon/:bearer/meta/:type/:file",
    "/tv-addon/:bearer/stream/:type/:file",
    "/tv-addon/:bearer/player/:type/:id/:extra.json",
    "/tv-addon/art/:userId/:source/:imageId/:sig",
    "/tv-addon/rart/:userId/:library/:itemId/:role/:sig",
    "/tv-addon/image/:userId/:title/:role/:file",
    "/tv-addon/media/:ticket",
    "/tv-addon/subtitle/:file",
  ], (_req, res) => {
    addonHeaders(res);
    res.status(204).end();
  });

  // A link issued before links were sealed is sealed once, the first time the TV loads it, so
  // it can be shown again without rotating it. One write per account, never repeated.
  const remembering = new Set<string>();
  const rememberLegacyLink = (userId: string, bearer: string) => {
    if (remembering.has(userId)) return;
    remembering.add(userId);
    void store.update((state) => {
      const user = findUserById(state.users ?? [], userId);
      return user ? rememberAddonInstallation(user, bearer) : false;
    }).catch(() => undefined).finally(() => remembering.delete(userId));
  };

  // Only the routes a link answers: an unknown path stays on the cheap 404 without a lookup.
  app.use("/tv-addon/:bearer", (req, _res, next) => {
    const bearer = String(req.params.bearer);
    if (deps.addonUse && req.method === "GET" && ADDON_BEARER.test(bearer) && ADDON_USE_PATH.test(req.path)) {
      const install = readAddonInstallation(store, bearer);
      if (install) deps.addonUse.note(install, clientAddress(req));
    }
    next();
  });

  app.get("/tv-addon/:bearer/manifest.json", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const bearer = String(req.params.bearer);
    const install = ADDON_BEARER.test(bearer) ? deps.actAsInstallation(req, bearer) : undefined;
    if (!install) return notFound(res);
    if (install.addonInstallationSealed === undefined) rememberLegacyLink(install.id, bearer);
    const catalogs = catalogsForInstall(req, install);
    res.json(manifestFor(catalogs, mirroredAddons(install), addonBaseUrl(req)));
  }));

  const catalogRoute = asyncRoute(async (req, res) => {
    addonHeaders(res);
    const bearer = String(req.params.bearer);
    const type = String(req.params.type);
    const install = ADDON_BEARER.test(bearer) ? readAddonInstallation(store, bearer) : undefined;
    if (!install) return notFound(res);
    const rawLast = req.path.slice(req.path.lastIndexOf("/") + 1);
    if (!rawLast.endsWith(".json")) return res.json({ metas: [] });
    const catalogId = String(req.params.catalog ?? "");
    const find = catalogId.startsWith("find.");
    const targetCatalogId = find ? catalogId.slice("find.".length) : catalogId;
    const rawExtra = req.params.extra === undefined ? "" : rawLast.slice(0, -5);
    const query = new URLSearchParams(rawExtra);
    const searchValue = query.get("search");
    if (find && searchValue === null) return res.json({ metas: [] });
    const rawSkip = query.get("skip") ?? "";
    const skip = /^\d+$/.test(rawSkip) && Number(rawSkip) <= 100_000 ? Number(rawSkip) : 0;
    const search = searchValue === null ? undefined : searchValue.slice(0, 200);
    const genreValue = query.get("genre");
    // A TV keeps the manifest it read, so the "all" option written in an earlier interface
    // language still means no filter.
    const genre = genreValue === null || ALL_GENRE_TEXTS.has(genreValue) ? undefined : genreValue.slice(0, 200);
    const homeCatalog = /^home\.([A-Za-z0-9_-]+)$/.exec(targetCatalogId);
    if (homeCatalog) {
      const installationSid = addonInstallationSid(install);
      if (!installationSid) return notFound(res);
      if (!lookups.allow(installationSid)) {
        res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
        return res.status(429).json({ metas: [] });
      }
      if (skip > 0) return res.json({ metas: [] });
      const base = addonBaseUrl(req);
      if (!base) return res.json({ metas: [] });
      let rowId: string;
      try {
        rowId = Buffer.from(homeCatalog[1]!, "base64url").toString();
      } catch {
        return res.json({ metas: [] });
      }
      const account = deps.actAsInstallation(req, bearer);
      if (!account) return notFound(res);
      const builtWith = accessPrint(account);
      const row = await deps.home.row(req, res, rowId as HomeRowId, { remote: Boolean(mediaServerTv) })
        .catch(() => undefined);
      if (!row) return res.json({ metas: [] });
      const currentInstall = readAddonInstallation(store, bearer);
      if (!currentInstall || currentInstall.id !== install.id || addonInstallationSid(currentInstall) !== installationSid) {
        return notFound(res);
      }
      const metas = await homeRowMetas(req, currentInstall, base, row.items);
      const finalInstall = readAddonInstallation(store, bearer);
      if (!finalInstall || finalInstall.id !== install.id || addonInstallationSid(finalInstall) !== installationSid) {
        return notFound(res);
      }
      // Rights, addon grants or library grants that moved while the row was built: the row is
      // stale as a whole, and the next request builds it again under the new ones.
      if (accessPrint(finalInstall) !== builtWith) return res.json({ metas: [] });
      // The row itself and each library item it names, as the account sees them now: a list
      // no longer shared, a row hidden from Home or a folder hidden inside a visible library
      // while the row was built must not leave with it.
      if (!deps.home.order(req).some((entry) => entry.id === rowId)) return res.json({ metas: [] });
      const finalViewer: Viewer = { id: finalInstall.id, role: finalInstall.role };
      const finalLibraries = catalogLibraries(finalViewer);
      const stillVisible = (key: string): boolean => {
        const parsed = parseLibraryPath(key);
        const library = parsed ? libraryFor(finalLibraries, parsed.libraryId) : undefined;
        return Boolean(parsed && library && !deps.nestedHidden(library, parsed.relative, finalViewer));
      };
      return sendJson(req, res, { metas: metas
        .filter((entry) => (entry.libraryKey === undefined || stillVisible(entry.libraryKey))
          // A media-server title needs one of its libraries still visible.
          && (entry.remoteLibraryIds === undefined
            || entry.remoteLibraryIds.some((id) => remoteAccessSnapshot(deps, finalInstall, id) !== undefined)))
        .map((entry) => entry.meta) });
    }

    const remoteCatalog = /^rem\.(rlib_[0-9a-f]{32})\.(movie|series)$/.exec(targetCatalogId);
    if (remoteCatalog) {
      if (!mediaServerTv || (type !== "movie" && type !== "series") || remoteCatalog[2] !== type) return res.json({ metas: [] });
      const installationSid = addonInstallationSid(install);
      if (!installationSid) return notFound(res);
      if (!lookups.allow(installationSid)) {
        res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
        return res.status(429).json({ metas: [] });
      }
      const base = addonBaseUrl(req);
      if (!base || genre !== undefined) return res.json({ metas: [] });
      const active = deps.actAsInstallation(req, bearer);
      if (!active || active.id !== install.id || addonInstallationSid(active) !== installationSid) return notFound(res);
      const library = store.remoteLibraries().find((candidate) => candidate.id === remoteCatalog[1]);
      const snapshot = library ? remoteAccessSnapshot(deps, active, library.id) : undefined;
      if (!library || !snapshot || !REMOTE_LIBRARY_TYPES[library.type].includes(type)) return res.json({ metas: [] });
      const cursorKey = `${installationSid}\0${library.id}\0${type}\0${search ?? ""}\0${skip}`;
      const cursor = skip === 0 ? undefined : remotePageCursors.get(cursorKey);
      if (skip > 0 && cursor === undefined) return res.json({ metas: [] });
      const authority = authorityOf(req);
      const disconnect = new AbortController();
      res.once("close", () => disconnect.abort());
      let page: MediaServerBrowsePage;
      try {
        // A TV row is a flat list of titles whatever the library's own browse setting: a mixed
        // library is a folder tree on the web, and its root alone holds no films.
        page = await mediaServerTv.manager.browseDirectory(authority, library.id, {
          mode: "titles",
          limit: "100",
          type,
          ...(search === undefined ? {} : { search }),
          ...(cursor === undefined ? {} : { cursor }),
        }, disconnect.signal);
      } catch {
        return res.json({ metas: [] });
      }
      if (disconnect.signal.aborted) return;
      try {
        authority.assertCurrent();
      } catch {
        return notFound(res);
      }
      const currentInstall = readAddonInstallation(store, bearer);
      if (!currentInstall || currentInstall.id !== install.id || addonInstallationSid(currentInstall) !== installationSid) {
        return notFound(res);
      }
      if (!remoteAccessCurrent(deps, snapshot)) return res.json({ metas: [] });
      // Two items of one film (two versions, one IMDb id) are one title on the TV.
      const seen = new Set<string>();
      const metas = page.items.flatMap((item) => {
        const meta = remoteCatalogueMeta(base, currentInstall, library, item, type);
        if (!meta || seen.has(`${meta.type}:${meta.id}`)) return [];
        seen.add(`${meta.type}:${meta.id}`);
        // The row found this title; its sources are looked up by id later, and a provider
        // that cannot search by id alone needs the title to find it again.
        if (meta.id.startsWith("tt") && item.name && item.name.length <= REMOTE_TITLE_HINT_MAX) {
          remoteTitleHints.remember(titleHintKey(installationSid, library.id, type, meta.id), item.name);
        }
        return [meta];
      });
      if (page.cursor !== undefined) {
        // Stremio asks for the next page at `skip` plus what it was shown; a page that lost a
        // duplicate is shorter than the provider's, so both counts lead on.
        for (const next of new Set([skip + page.items.length, skip + metas.length])) {
          remotePageCursors.remember(
            `${installationSid}\0${library.id}\0${type}\0${search ?? ""}\0${next}`,
            page.cursor,
          );
        }
      }
      return sendJson(req, res, { metas });
    }

    const addonCatalog = ADDON_CATALOGUE_ID.exec(targetCatalogId);
    if (addonCatalog) {
      const addonKey = Buffer.from(addonCatalog[1]!, "base64url").toString();
      const sourceCatalogId = Buffer.from(addonCatalog[2]!, "base64url").toString();
      const addons = mirroredAddons(install);
      const addon = addons.find((entry) => entry.key === addonKey);
      const definition = addon?.manifest.catalogs?.find((entry) => entry.id === sourceCatalogId && entry.type === type);
      if (!addon || !definition) return res.json({ metas: [] });
      const installationSid = addonInstallationSid(install);
      if (!installationSid) return notFound(res);
      if (!lookups.allow(installationSid)) {
        res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
        return res.status(429).json({ metas: [] });
      }
      const base = addonBaseUrl(req);
      if (!base) return res.json({ metas: [] });
      const declared = catalogueExtras(definition);
      if (!declared) return res.json({ metas: [] });
      const declaredGenre = declared.find((entry) => entry.name === "genre");
      if (genre !== undefined && declaredGenre?.options?.length && !declaredGenre.options.includes(genre)) {
        return res.json({ metas: [] });
      }
      // No paging asked of an addon that offers none.
      if (skip > 0 && !declared.some((entry) => entry.name === "skip")) return res.json({ metas: [] });
      // A Home row asks without the extras the addon requires; the web's defaults fill them.
      const defaults = homeCatalogExtras(definition);
      const requiredGenre = declaredGenre?.isRequired && typeof defaults.genre === "string" ? defaults.genre : undefined;
      const effectiveGenre = genre ?? requiredGenre;
      const extra = {
        ...(search !== undefined ? { search } : {}),
        skip,
        ...(effectiveGenre !== undefined ? { genre: effectiveGenre } : {}),
      };
      const disconnect = new AbortController();
      res.once("close", () => disconnect.abort());
      const items = await deps.addonCatalog(addon, type, definition.id, extra, disconnect.signal).catch(() => []);
      if (disconnect.signal.aborted) return;
      const currentInstall = readAddonInstallation(store, bearer);
      if (!currentInstall || currentInstall.id !== install.id || addonInstallationSid(currentInstall) !== installationSid) {
        return notFound(res);
      }
      const currentAddon = mirroredAddons(currentInstall).find((entry) => entry.key === addonKey);
      const currentDefinition = currentAddon?.manifest.catalogs?.find((entry) => entry.id === sourceCatalogId && entry.type === type);
      if (!currentAddon || !currentDefinition
        || !readAddonInstallationAccount(store, currentInstall, { addonKey })) {
        return res.json({ metas: [] });
      }
      return sendJson(req, res, { metas: distinctMetas(items).map((item) => tvMeta(item, base, currentInstall, addonKey, false)) });
    }
    const catalog = /^lib\.(lib_[0-9a-f]{8})\.(movie|series)$/.exec(targetCatalogId);
    if (!catalog || (type !== "movie" && type !== "series") || catalog[2] !== type) return res.json({ metas: [] });
    const installationSid = addonInstallationSid(install);
    if (!installationSid) return notFound(res);
    if (!lookups.allow(installationSid)) {
      res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
      return res.status(429).json({ metas: [] });
    }
    const base = addonBaseUrl(req);
    if (!base) return res.json({ metas: [] });
    const libraryId = catalog[1]!;
    const viewer: Viewer = { id: install.id, role: install.role };
    if (genre !== undefined) return res.json({ metas: [] });
    const foldedQuery = foldSearch((search ?? "").trim());
    const words = foldedQuery.split(/\s+/).filter(Boolean);

    const titles = await titlesFor(viewer).catch((): AddonLibraryTitle[] => []);
    const currentInstall = readAddonInstallation(store, bearer);
    if (!currentInstall || currentInstall.id !== install.id || addonInstallationSid(currentInstall) !== installationSid) {
      return notFound(res);
    }
    // Visibility is judged with the account as it is now, not as it was before the listing.
    const current: Viewer = { id: currentInstall.id, role: currentInstall.role };
    const library = libraryFor(catalogLibraries(current), libraryId);
    if (!library || (library.type !== "mixed" && library.type !== type)
      || !readAddonInstallationAccount(store, currentInstall, { libraryId })) return res.json({ metas: [] });

    const visible = visibility(current);
    const matches = prepared(titles).filter((row) => row.title.libraryId === libraryId && row.title.kind === type
      && (words.length === 0 || words.every((word) => row.name.includes(word) || row.label.includes(word))));
    // The listing is already in name order; a search only lifts the titles that start with it.
    const ordered = foldedQuery
      ? [...matches.filter((row) => row.name.startsWith(foldedQuery)), ...matches.filter((row) => !row.name.startsWith(foldedQuery))]
      : matches;

    const seen = new Set<string>();
    const page: PreparedTitle[] = [];
    let skipped = 0;
    for (const row of ordered) {
      if (page.length >= 100) break;
      if (seen.has(row.id) || !visible(row.title)) continue;
      seen.add(row.id);
      if (skipped < skip) { skipped += 1; continue; }
      page.push(row);
    }
    const metas = [];
    for (const row of page) {
      const poster = imageUrl(base, currentInstall, row.title, "poster");
      if (!poster) return res.json({ metas: [] });
      metas.push({
        id: row.id,
        type,
        name: row.title.name,
        poster,
        posterShape: "poster",
        ...(row.title.year ? { releaseInfo: row.title.year } : {}),
        ...(row.title.description ? { description: row.title.description } : {}),
      });
    }
    return sendJson(req, res, { metas });
  });
  app.get("/tv-addon/:bearer/catalog/:type/:catalog.json", catalogRoute);
  app.get("/tv-addon/:bearer/catalog/:type/:catalog/:extra.json", catalogRoute);

  app.get("/tv-addon/:bearer/meta/:type/:file", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const bearer = String(req.params.bearer);
    const type = String(req.params.type);
    const file = String(req.params.file);
    const install = ADDON_BEARER.test(bearer) ? readAddonInstallation(store, bearer) : undefined;
    if (!install) return notFound(res);
    if (!file.endsWith(".json")) return res.json({ meta: null });
    const id = file.slice(0, -5);
    const soff = (type === "movie" || type === "series") && ADDON_SOFF_MOVIE.test(id);
    const remote = type === "movie" || type === "series" ? parseRemoteItemId(id) : undefined;
    const addonPrefixes = soff || remote ? [] : metaPrefixes(install);
    const addonMeta = !soff && !remote && isAddonMetaId(id, addonPrefixes);
    if (!soff && !remote && !addonMeta) return res.json({ meta: null });
    const installationSid = addonInstallationSid(install);
    if (!installationSid) return notFound(res);
    if (!lookups.allow(installationSid)) {
      res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
      return res.status(429).json({ meta: null });
    }
    const base = addonBaseUrl(req);
    if (!base) return res.json({ meta: null });
    if (remote && !mediaServerTv) return res.json({ meta: null });
    if (remote && mediaServerTv) {
      const active = deps.actAsInstallation(req, bearer);
      if (!active || active.id !== install.id || addonInstallationSid(active) !== installationSid) return notFound(res);
      const library = store.remoteLibraries().find((candidate) => candidate.id === remote.libraryId);
      const snapshot = library ? remoteAccessSnapshot(deps, active, library.id) : undefined;
      if (!library || !snapshot || !REMOTE_LIBRARY_TYPES[library.type].includes(type as "movie" | "series")) {
        return res.json({ meta: null });
      }
      const authority = authorityOf(req);
      const disconnect = new AbortController();
      res.once("close", () => disconnect.abort());
      let detail: MediaServerDetail;
      try {
        detail = await mediaServerTv.manager.itemDetail(authority, library.id, remote.itemId, disconnect.signal);
      } catch {
        return res.json({ meta: null });
      }
      if (disconnect.signal.aborted) return;
      try {
        authority.assertCurrent();
      } catch {
        return notFound(res);
      }
      let current = remoteAccessCurrent(deps, snapshot);
      if (!current) return res.json({ meta: null });
      try {
        if (detail.item.type !== type || requestItemId(detail.item.id) !== remote.itemId) return res.json({ meta: null });
      } catch {
        return res.json({ meta: null });
      }
      const videos: RemoteEpisodeVideo[] = [];
      if (type === "series") {
        let cursor: string | undefined;
        const seen = new Set<string>();
        const cursors = new Set<string>();
        // A long series is a few pages; a provider that never ends, repeats itself or answers
        // slowly is cut off rather than followed. The deadline aborts a page still in flight,
        // and the episodes read by then are the answer.
        const deadline = AbortSignal.timeout(Math.max(0, deps.remoteEpisodesDeadlineMs ?? REMOTE_EPISODES_DEADLINE_MS));
        const episodesSignal = AbortSignal.any([disconnect.signal, deadline]);
        for (let pages = 0; pages < REMOTE_EPISODE_PAGE_LIMIT && !deadline.aborted; pages += 1) {
          let page: MediaServerBrowsePage;
          try {
            page = await mediaServerTv.manager.itemEpisodes(
              authority,
              library.id,
              remote.itemId,
              { limit: "100", ...(cursor === undefined ? {} : { cursor }) },
              episodesSignal,
              { overviews: true },
            );
          } catch {
            if (disconnect.signal.aborted) return;
            if (deadline.aborted) break;
            return res.json({ meta: null });
          }
          if (disconnect.signal.aborted) return;
          try {
            authority.assertCurrent();
          } catch {
            return notFound(res);
          }
          current = remoteAccessCurrent(deps, snapshot);
          if (!current) return res.json({ meta: null });
          const before = seen.size;
          for (const episode of page.items) {
            if (episode.type !== "episode" || episode.season === undefined || episode.episode === undefined) continue;
            let episodeId: string;
            try {
              episodeId = requestItemId(episode.id);
            } catch {
              continue;
            }
            if (seen.has(episodeId)) continue;
            seen.add(episodeId);
            const overview = providerText(episode.overview, library);
            const thumbnail = episode.poster ? remoteArtUrl(base, current, library.id, episodeId, "poster") : undefined;
            videos.push({
              id: remoteItemId(library.id, episodeId),
              title: providerText(episode.name, library) ?? "",
              season: episode.season,
              episode: episode.episode,
              ...(episode.premiereDate === undefined ? {} : { released: episode.premiereDate }),
              ...(overview ? { overview } : {}),
              ...(thumbnail ? { thumbnail } : {}),
            });
            if (videos.length >= 5_000) break;
          }
          // A page that adds no new episode is the provider going round in circles.
          if (videos.length >= 5_000 || page.cursor === undefined || cursors.has(page.cursor) || seen.size === before) break;
          cursors.add(page.cursor);
          cursor = page.cursor;
        }
      }
      current = remoteAccessCurrent(deps, snapshot);
      if (!current) return res.json({ meta: null });
      return sendJson(req, res, { meta: remoteDetailMeta(base, current, library, detail.item, type as "movie" | "series", videos) });
    }
    if (addonMeta) {
      const viewer: Viewer = { id: install.id, role: install.role };
      const disconnect = new AbortController();
      res.once("close", () => disconnect.abort());
      const providers = providerSet(install);
      const meta = await deps.titleMeta(type, id, deps.languageOf(install.id), viewer, disconnect.signal).catch(() => null);
      if (disconnect.signal.aborted) return;
      const currentInstall = readAddonInstallation(store, bearer);
      if (!currentInstall || currentInstall.id !== install.id || addonInstallationSid(currentInstall) !== installationSid) {
        return notFound(res);
      }
      // The answer is merged from the providers allowed when it was asked; one lost meanwhile
      // may still be in it, so a changed set voids the answer rather than filtering it.
      if (!readAddonInstallationAccount(store, currentInstall) || providerSet(currentInstall) !== providers
        || !isAddonMetaId(id, metaPrefixes(currentInstall))) {
        return res.json({ meta: null });
      }
      const owner = ownerOfId(mirroredAddons(currentInstall), type, id);
      return sendJson(req, res, { meta: meta ? tvMeta(meta, base, currentInstall, owner?.key, true) : null });
    }
    const viewer: Viewer = { id: install.id, role: install.role };
    const title = await resolveSoff(viewer, id.slice(5), type as "movie" | "series").catch(() => undefined);
    if (!title) return res.json({ meta: null });
    let files: Array<AddonLocalCopy & { season?: number; episode?: number }> = [];
    if (type === "series") files = await titleFiles(title.key, viewer).catch((): typeof files => []);
    const currentInstall = readAddonInstallation(store, bearer);
    if (!currentInstall || currentInstall.id !== install.id || addonInstallationSid(currentInstall) !== installationSid
      || !readAddonInstallationAccount(store, currentInstall, { libraryId: title.libraryId })
      || !titleVisible(title, { id: currentInstall.id, role: currentInstall.role })) return res.json({ meta: null });
    const poster = imageUrl(base, currentInstall, title, "poster");
    const background = imageUrl(base, currentInstall, title, "background");
    if (!poster || !background) return res.json({ meta: null });
    // The episode files were listed with the account as it was; a season folder it has lost
    // since then must not show, even while the series itself stays visible.
    const episodeVisible = visibility({ id: currentInstall.id, role: currentInstall.role });
    files = files.filter((copy) => episodeVisible(copy)
      && readAddonInstallationAccount(store, currentInstall, { libraryId: copy.libraryId }) !== undefined);
    const videos = new Map<string, {
      id: string;
      title: string;
      season: number;
      episode: number;
      released: string;
    }>();
    for (const file of files) {
      if (file.season === undefined || file.episode === undefined) continue;
      const key = `${file.season}:${file.episode}`;
      if (videos.has(key)) continue;
      videos.set(key, {
        id: `soff:${id.slice(5)}:${file.season}:${file.episode}`,
        title: `S${String(file.season).padStart(2, "0")}E${String(file.episode).padStart(2, "0")}`,
        season: file.season,
        episode: file.episode,
        released: file.modified,
      });
    }
    return sendJson(req, res, { meta: {
      id,
      type,
      name: title.name,
      poster,
      background,
      ...(title.description ? { description: title.description } : {}),
      ...(title.year ? { releaseInfo: title.year } : {}),
      ...(type === "series" ? { videos: [...videos.values()].sort((left, right) =>
        left.season - right.season || left.episode - right.episode) } : {}),
    } });
  }));

  app.get("/tv-addon/rart/:userId/:library/:itemId/:role/:sig", asyncRoute(async (req, res) => {
    addonHeaders(res);
    if (req.query.c !== undefined && req.query.c !== "2") {
      throw new AppError("The request was not understood.", "err.invalidRequest", 400);
    }
    if (!mediaServerTv) return notFound(res);
    const userId = String(req.params.userId);
    const role = String(req.params.role);
    const signature = String(req.params.sig);
    if ((role !== "poster" && role !== "background") || !ADDON_IMAGE_SIGNATURE.test(signature)) return notFound(res);
    let libraryId: string;
    let itemId: string;
    try {
      libraryId = Buffer.from(String(req.params.library), "base64url").toString();
      itemId = requestItemId(String(req.params.itemId));
    } catch {
      return notFound(res);
    }
    if (!/^rlib_[0-9a-f]{32}$/.test(libraryId)) return notFound(res);
    const user = findUserById(store.users(), userId);
    const snapshot = user ? remoteAccessSnapshot(deps, user, libraryId) : undefined;
    if (!user || !snapshot || !sameSignature(signature, remoteArtSignature(user, libraryId, itemId, role))) return notFound(res);
    if (!remoteArtLookups.allow(snapshot.installationSid)) {
      res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
      return res.status(429).end();
    }
    const authority: MediaServerAuthority = {
      actor: { id: user.id, secret: user.secret },
      assertCurrent: () => {
        const current = remoteAccessCurrent(deps, snapshot);
        if (!current || !sameSignature(signature, remoteArtSignature(current, libraryId, itemId, role))) {
          throw new ResourceError(404, "RESOURCE_NOT_FOUND");
        }
      },
    };
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
    let response: Response;
    try {
      response = await mediaServerTv.manager.readArtwork(
        authority,
        libraryId,
        itemId,
        role === "poster" ? "Primary" : "Backdrop",
        disconnect.signal,
        { size: role === "poster" ? "tile" : "detail" },
      );
    } catch {
      return notFound(res);
    }
    if (disconnect.signal.aborted) return;
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return notFound(res);
    }
    const type = response.headers.get("content-type") ?? "application/octet-stream";
    if (type.toLowerCase().startsWith("image/svg+xml")) {
      await response.body.cancel().catch(() => undefined);
      return notFound(res);
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const bytes = Buffer.from(chunk.value);
        total += bytes.length;
        if (total > REMOTE_ART_MAX_BYTES) throw new Error("Too large");
        chunks.push(bytes);
      }
    } catch {
      await reader.cancel().catch(() => undefined);
      return notFound(res);
    }
    if (disconnect.signal.aborted) return;
    const current = remoteAccessCurrent(deps, snapshot);
    if (!current || !sameSignature(signature, remoteArtSignature(current, libraryId, itemId, role))) return notFound(res);
    const bytes = Buffer.concat(chunks, total);
    const etag = `"${createHash("sha256").update(bytes).digest("base64url")}"`;
    res.setHeader("content-type", type);
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("etag", etag);
    res.setHeader("cache-control", REMOTE_IMAGE_CACHE_CONTROL);
    if (ifNoneMatchMatches(req.header("if-none-match"), etag)) return void res.status(304).end();
    res.end(bytes);
  }));

  app.get("/tv-addon/art/:userId/:source/:imageId/:sig", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const userId = String(req.params.userId);
    const rawSource = String(req.params.source);
    const imageId = String(req.params.imageId);
    const signature = String(req.params.sig);
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(rawSource) || !ADDON_IMAGE_SIGNATURE.test(imageId)
      || !ADDON_IMAGE_SIGNATURE.test(signature)) return notFound(res);
    const source = rawSource === HOME_ART_SOURCE ? HOME_ART_SOURCE : Buffer.from(rawSource, "base64url").toString();
    // The picture lives as long as the account may still use the Home row or addon it came from.
    const allowed = (user: UserRecord | undefined): user is UserRecord => {
      if (!user || !readAddonInstallationAccount(store, user)) return false;
      if (source === HOME_ART_SOURCE) return sameSignature(signature, artSignature(user, HOME_ART_KEY, imageId));
      return Boolean(mirroredAddons(user).some((addon) => addon.key === source)
        && sameSignature(signature, artSignature(user, source, imageId)));
    };
    const user = findUserById(store.users(), userId);
    if (!allowed(user) || !deps.images.source(imageId)) return notFound(res);
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());
    const cached = await deps.images.fetch(imageId, disconnect.signal);
    const bytes = await deps.images.readCached(imageId, disconnect.signal);
    if (disconnect.signal.aborted) return;
    const current = findUserById(store.users(), userId);
    if (!cached || !bytes || !allowed(current)
      || addonInstallationSid(current) !== addonInstallationSid(user)) return notFound(res);
    if (cached.type.toLowerCase().startsWith("image/svg+xml")) return notFound(res);
    res.setHeader("content-type", cached.type);
    res.setHeader("cache-control", "private, max-age=86400");
    res.end(bytes);
  }));

  app.get("/tv-addon/image/:userId/:title/:role/:file", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const userId = String(req.params.userId);
    const h = String(req.params.title);
    const role = String(req.params.role);
    const file = String(req.params.file);
    if ((role !== "poster" && role !== "background") || !ADDON_IMAGE_TITLE.test(h) || !file.endsWith(".jpg")) return notFound(res);
    const signature = file.slice(0, -4);
    if (!ADDON_IMAGE_SIGNATURE.test(signature)) return notFound(res);
    const user = findUserById(store.users(), userId);
    if (!user || !readAddonInstallationAccount(store, user)) return notFound(res);
    if (!sameSignature(signature, imageSignature(user, h, role))) return notFound(res);
    const viewer: Viewer = { id: user.id, role: user.role };
    const title = (await titlesByHash(viewer, h).catch((): AddonLibraryTitle[] => []))[0];
    if (!title || !readAddonInstallationAccount(store, user, { libraryId: title.libraryId })) return notFound(res);
    const artwork = await titleArtwork(title.key, role).catch(() => undefined);
    // The account is read again: a role change or a rotated installation during the walk counts.
    const now = findUserById(store.users(), userId);
    if (!artwork || !now || !readAddonInstallationAccount(store, now, { libraryId: title.libraryId })
      || !sameSignature(signature, imageSignature(now, h, role))
      || !titleVisible(title, { id: now.id, role: now.role })) return notFound(res);
    res.setHeader("cache-control", "private, max-age=86400");
    res.sendFile(artwork, { dotfiles: "allow" }, (error) => {
      if (error && !res.headersSent) notFound(res);
    });
  }));

  interface MediaServerSourceEntry {
    stream: PublicStream;
    libraryId: string;
    snapshot: RemoteAccessSnapshot;
    lookup: MediaServerSourceLookup;
  }

  const boundedConcurrent = async <T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> => {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        await work(items[index]!);
      }
    }));
  };

  const mediaServerMatchEntries = async (
    user: UserRecord,
    authority: MediaServerAuthority,
    owner: ResourceOwner,
    type: "movie" | "series",
    id: string,
    parentSignal: AbortSignal,
  ): Promise<MediaServerSourceEntry[]> => {
    if (!mediaServerTv) return [];
    const connections = store.mediaConnections();
    const libraries = store.remoteLibraries()
      .filter((library) => remoteLibraryVisibleTo(connections, library, { id: user.id, role: user.role }))
      .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
    if (!libraries.length) return [];
    const controller = new AbortController();
    const abort = () => controller.abort();
    parentSignal.addEventListener("abort", abort, { once: true });
    if (parentSignal.aborted) controller.abort();
    const deadlineMs = Math.max(0, deps.remoteLookupTimeoutMs ?? Math.min(STREAM_TIMEOUT_MS, TV_SOURCE_LIST_DEADLINE_MS));
    const timer = setTimeout(abort, deadlineMs);
    timer.unref();
    const matched: MediaServerSourceEntry[] = [];
    const work = boundedConcurrent(libraries, 2, async (library) => {
      if (controller.signal.aborted) return;
      const snapshot = remoteAccessSnapshot(deps, user, library.id);
      if (!snapshot) return;
      try {
        const hint = remoteTitleHints.get(titleHintKey(owner.sid, library.id, type, id.split(":")[0]!));
        let streams = await mediaServerTv.sources.matched(
          authority,
          owner,
          library.id,
          type,
          id,
          controller.signal,
          hint,
        );
        if (controller.signal.aborted) return;
        // A title renamed since the row was read is still found by id alone.
        if (hint !== undefined && !streams.length) {
          streams = await mediaServerTv.sources.matched(authority, owner, library.id, type, id, controller.signal);
          if (controller.signal.aborted) return;
        }
        for (const stream of streams) {
          if (stream.kind !== "remote") continue;
          matched.push({
            stream,
            libraryId: stream.libraryId ?? library.id,
            snapshot,
            lookup: { match: id, type, ...(hint === undefined ? {} : { hint }) },
          });
        }
      } catch {
        // A failed library is absent from this source list.
      }
    }).catch(() => undefined);
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        if (controller.signal.aborted) return resolve();
        controller.signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);
    clearTimeout(timer);
    controller.abort();
    parentSignal.removeEventListener("abort", abort);
    return [...matched];
  };

  const mediaServerItemEntries = async (
    user: UserRecord,
    authority: MediaServerAuthority,
    owner: ResourceOwner,
    type: "movie" | "series",
    item: RemoteItemId,
    parentSignal: AbortSignal,
  ): Promise<MediaServerSourceEntry[]> => {
    if (!mediaServerTv) return [];
    const library = store.remoteLibraries().find((candidate) => candidate.id === item.libraryId);
    const snapshot = library ? remoteAccessSnapshot(deps, user, library.id) : undefined;
    if (!library || !snapshot || !REMOTE_LIBRARY_TYPES[library.type].includes(type)) return [];
    try {
      const streams = await mediaServerTv.sources.list(authority, owner, library.id, item.itemId, parentSignal);
      return streams.flatMap((stream) => stream.kind === "remote"
        ? [{ stream, libraryId: stream.libraryId ?? library.id, snapshot, lookup: { item: item.itemId } }]
        : []);
    } catch {
      return [];
    }
  };

  const mediaServerSourceText = (entry: MediaServerSourceEntry, user: UserRecord): {
    name: string;
    title: string;
    filename: string | undefined;
  } => {
    const source = entry.stream;
    const record = store.remoteLibraries().find((candidate) => candidate.id === entry.libraryId);
    // Every provider string, the version label behind the file name included, passes the
    // connection-aware filter: the playback address alone does not know the server's name.
    const clean = (line: string | undefined) => record ? providerText(line, record) : line;
    const filename = clean(source.behaviorHints.filename);
    const own = [source.title, source.description]
      .map(clean)
      .filter((line): line is string => Boolean(line));
    const lines = own.length ? [...new Set(own)] : [clean(source.name) ?? filename ?? "Media server"];
    const library = entry.stream.libraryName ?? record?.name;
    if (library) {
      const connection = record ? store.mediaConnections().find((candidate) => candidate.id === record.connectionId) : undefined;
      lines.push(safeSourceText(library, {
        url: connection?.baseUrl,
        behaviorHints: { filename: library },
      }) ?? library);
    }
    const size = source.behaviorHints.videoSize;
    const facts = size === undefined
      ? [videoCodecLabel(source.videoFacts?.codec), rangeLabel(source.videoFacts?.range), audioLabel(source.audioFacts)].filter(Boolean).join(" · ")
      : sourceFactsLine({ size, video: source.videoFacts, audio: source.audioFacts });
    if (facts) lines.push(facts);
    const languages = sourceLanguagesLine(
      source.audioLanguages ?? [],
      source.subtitleLanguages ?? [],
      (source.subtitleLanguages?.length ?? 0) > 0 ? uiText("player.subtitles", deps.languageOf(user.id)) : "",
    );
    if (languages) lines.push(languages);
    const height = heightLabel(source.videoFacts?.heightPixels);
    return {
      name: height ? `Stremio Offline\n${height}` : "Stremio Offline",
      title: lines.join("\n"),
      filename,
    };
  };

  app.get("/tv-addon/:bearer/stream/:type/:file", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const bearer = String(req.params.bearer);
    const type = String(req.params.type);
    const file = String(req.params.file);
    const install = ADDON_BEARER.test(bearer) ? readAddonInstallation(store, bearer) : undefined;
    if (!install) return notFound(res);
    const active = deps.actAsInstallation(req, bearer);
    if (!active || active.id !== install.id) return notFound(res);
    if (!file.endsWith(".json")) return res.json({ streams: [] });
    const id = file.slice(0, -5);
    if (type !== "movie" && type !== "series") return res.json({ streams: [] });
    const soffMovie = type === "movie" ? ADDON_SOFF_MOVIE.test(id) : false;
    const soffEpisode = type === "series" ? ADDON_SOFF_EPISODE.exec(id) : null;
    const remoteItem = parseRemoteItemId(id);
    const remoteSoff = remoteItem !== undefined;
    const addonId = !soffMovie && !soffEpisode && !remoteSoff && ADDON_CATALOGUE_SOURCE.test(id)
      && isAddonMetaId(id, metaPrefixes(install));
    if (type === "movie"
      ? !ADDON_MOVIE_ID.test(id) && !soffMovie && !remoteSoff && !addonId
      : !ADDON_SERIES_ID.test(id) && !soffEpisode && !remoteSoff && !addonId) {
      return res.json({ streams: [] });
    }
    const installationSid = addonInstallationSid(install);
    if (!installationSid) return notFound(res);
    if (!sourceLookups.allow(installationSid)) {
      res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
      return res.status(429).json({ streams: [] });
    }
    const viewer: Viewer = { id: install.id, role: install.role };
    const base = addonBaseUrl(req);
    if (!base) return res.json({ streams: [] });
    const owner: ResourceOwner = { userId: install.id, sid: installationSid, expiresAt: Date.now() + ADDON_TICKET_TTL_MS };
    const disconnect = new AbortController();
    res.once("close", () => disconnect.abort());

    const checkedCopies = async (copies: AddonLocalCopy[]) => {
      const checked = await Promise.all(copies.map(async (copy) => {
        if (!readableCopy(deps, owner, copy.key, copy.libraryId)) return undefined;
        const target = await libraryTarget(copy.key, viewer).catch(() => undefined);
        const info = target ? await stat(target).catch(() => undefined) : undefined;
        return target && info?.isFile() ? { copy, size: info.size, target } : undefined;
      }));
      return checked.filter((item): item is { copy: AddonLocalCopy; size: number; target: string } => item !== undefined);
    };
    const factsDeadline = Date.now() + TV_SOURCE_FACTS_DEADLINE_MS;
    const withFacts = async (candidates: Array<{ copy: AddonLocalCopy; size: number; target: string }>) => {
      const facts = deps.localCopyFacts
        ? Promise.resolve()
          .then(() => deps.localCopyFacts!(candidates.map(({ copy, size }) => ({
            key: copy.key,
            libraryId: copy.libraryId,
            size,
            modified: copy.modified,
          }))))
          .catch((): Map<string, AddonLocalCopyFacts> => new Map())
        : Promise.resolve(new Map<string, AddonLocalCopyFacts>());
      const sidecars = Promise.all(candidates.map(async ({ copy, target }) => [
        copy.key,
        await offeredSidecars(target).then(({ names }) => names.slice(0, TV_SUBTITLE_LIMIT)).catch((): string[] => []),
      ] as const)).then((entries) => new Map<string, string[]>(entries));
      return { candidates, facts, sidecars };
    };

    // The local copies and the addons are asked side by side: a slow addon must not add up
    // with a slow NAS disk, and copies are checked on disk in parallel for the same reason.
    const localLookup = soffMovie || soffEpisode || remoteSoff
      ? (async () => {
        if (remoteSoff) return withFacts([]);
        const match = soffEpisode ?? /^soff:(.*)$/.exec(id)!;
        const title = await resolveSoff(viewer, match[1]!, type).catch(() => undefined);
        if (!title) return withFacts([]);
        const files = await titleFiles(title.key, viewer)
          .catch((): Array<AddonLocalCopy & { season?: number; episode?: number }> => []);
        const selected = soffEpisode
          ? files.filter((copy) => copy.season === Number(soffEpisode[2]) && copy.episode === Number(soffEpisode[3]))
          : files;
        return withFacts(await checkedCopies(selected));
      })()
      : (async () => withFacts(await checkedCopies(
        await localCopies(type, id, viewer).catch((): AddonLocalCopy[] => []),
      )))();
    const streamAddons = soffMovie || soffEpisode || remoteSoff || (install.child && !install.catalogue)
      ? []
      : orderedForUser(
        allowedAddons(store.addons(), viewer),
        orderFor(install, "streams", orderSource),
      ).filter((addon) => !isTvAddonUrl(addon.manifestUrl));
    // What each provider was when it was asked: one switched off, given another role or
    // refreshed meanwhile is not the provider whose answer came back.
    const askedProviders = new Map(streamAddons.map((addon) => [addon.key, providerPrint(addon)]));
    const remoteLookup = streamAddons.length
      ? loadRemoteStreams(streamAddons, type, id, disconnect.signal, TV_SOURCE_LIST_DEADLINE_MS).catch((): StreamItem[] => [])
      : Promise.resolve([]);
    const mediaServerLookup = mediaServerTv
      ? remoteItem
        ? mediaServerItemEntries(active, authorityOf(req), owner, type, remoteItem,
          AbortSignal.any([disconnect.signal, AbortSignal.timeout(TV_SOURCE_LIST_DEADLINE_MS)]))
        : (type === "movie" && ADDON_MOVIE_ID.test(id)) || (type === "series" && ADDON_SERIES_ID.test(id))
          ? mediaServerMatchEntries(active, authorityOf(req), owner, type, id, disconnect.signal)
          : Promise.resolve([])
      : Promise.resolve([]);
    const [{ candidates, facts: factsLookup, sidecars: sidecarLookup }, items, mediaEntries] = await Promise.all([localLookup, remoteLookup, mediaServerLookup]);
    // One deadline for the descriptions, counted from the request: the sources never wait
    // longer for them, whatever the disk (subtitle folders included) is doing.
    let factsTimer: NodeJS.Timeout | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      factsTimer = setTimeout(() => resolve(undefined), Math.max(0, factsDeadline - Date.now()));
    });
    const [facts, sidecarNames] = await Promise.all([
      Promise.race([factsLookup, deadline]).then((value) => value ?? new Map<string, AddonLocalCopyFacts>()),
      Promise.race([sidecarLookup, deadline]).then((value) => value ?? new Map<string, string[]>()),
    ]);
    clearTimeout(factsTimer);
    if (disconnect.signal.aborted) return;
    const usable = items.filter((item): item is StreamItem & { addonKey: string; url: string } => {
      if (typeof item.addonKey !== "string" || typeof item.url !== "string") return false;
      try {
        const url = new URL(item.url);
        return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
      } catch {
        return false;
      }
    }).slice(0, 50);

    // Everything below runs after the last await, so every listed source is authorized
    // against the installation and the grants as they are now, not as they were asked.
    const currentInstall = readAddonInstallation(store, bearer);
    if (!currentInstall || currentInstall.id !== install.id || addonInstallationSid(currentInstall) !== installationSid) {
      return notFound(res);
    }
    const listed = [];
    // Links already in this response must not be evicted to make room for the next one.
    const handedOut = new Set<string>();
    // The only copy of an episode and the lowest quality of several share one group, so a season goes on
    // where the number of copies changes. The better ones go on with their own quality.
    // By the label and not by pixels: two crops of one quality are one quality.
    const quality = (height: number | undefined) => Number.parseInt(heightLabel(height) ?? "0", 10);
    const libraryGroup = (libraryId: string, height: number | undefined, lowest: Map<string, number>) => type === "series"
      ? { bingeGroup: continuationGroup("library", libraryId, quality(height) > lowest.get(libraryId)! ? heightLabel(height)! : "") }
      : {};
    const heightInName = (key: string) => heightFromListing({ behaviorHints: { filename: posixBase(key) } });
    const lowestCopy = lowestBy(candidates, ({ copy }) => copy.libraryId, ({ copy }) => quality(heightInName(copy.key)));
    for (const { copy, size } of candidates) {
      if (!readableCopy(deps, owner, copy.key, copy.libraryId)) continue;
      const issued = tickets.issue({ kind: "local", owner, libraryId: copy.libraryId, key: copy.key, scope: type }, handedOut);
      if (!issued) continue;
      handedOut.add(issued.id);
      const url = `${base}/tv-addon/media/${issued.id}`;
      const subtitles = [];
      for (const name of sidecarNames.get(copy.key) ?? []) {
        const key = path.posix.join(path.posix.dirname(copy.key), name);
        if (!readableCopy(deps, owner, key, copy.libraryId)) continue;
        const language = sidecarLanguage(name);
        const subtitle = tickets.issue({
          kind: "subtitle",
          owner,
          libraryId: copy.libraryId,
          key,
          language,
          scope: type,
        }, handedOut);
        if (!subtitle) continue;
        handedOut.add(subtitle.id);
        subtitles.push({
          id: `${subtitle.id}`,
          url: `${base}/tv-addon/subtitle/${subtitle.id}.vtt`,
          lang: stremioLanguage(language) ?? uiText("player.subtitles", deps.languageOf(install.id)),
        });
      }
      const filename = safeName(posixBase(copy.key), copy.key) ?? "Local media";
      const notWebReady = !url.startsWith("https://") || !/\.(?:mp4|m4v)$/i.test(filename);
      let name = "Stremio Offline";
      let title = filename;
      let description = filename;
      const read = facts.get(copy.key);
      if (read) {
        const videoFacts = sourceVideoFacts(listedLocalCopyEvidence(
          { key: copy.key, size },
          0,
          filename,
          read,
        ));
        const summary = localCopySummary(read.info, read.subtitleSidecars);
        const height = heightLabel(videoFacts?.heightPixels);
        if (height) name += `\n${height}`;
        const languages = sourceLanguagesLine(
          summary.audioLanguages,
          summary.subtitleLanguages,
          summary.subtitleLanguages.length ? uiText("player.subtitles", deps.languageOf(install.id)) : "",
        );
        title = description = [
          filename,
          sourceFactsLine({ size, video: videoFacts, audio: summary.audioFacts }),
          ...(languages ? [languages] : []),
        ].join("\n");
      }
      const safeText = (value: string) => safeSourceText(value, { url, behaviorHints: { filename } }) ?? "";
      listed.push({
        name: safeText(name),
        title: safeText(title),
        description: safeText(description),
        url,
        behaviorHints: {
          filename,
          videoSize: size,
          // The file name only: what the file itself says may not have been read yet.
          ...libraryGroup(copy.libraryId, heightInName(copy.key), lowestCopy),
          ...(notWebReady ? { notWebReady: true } : {}),
        },
        ...(subtitles.length ? { subtitles } : {}),
      });
    }
    const seenMediaSources = new Set<string>();
    const lowestVersion = lowestBy(mediaEntries, (entry) => entry.libraryId, (entry) => quality(entry.stream.videoFacts?.heightPixels));
    for (const entry of mediaEntries) {
      if (seenMediaSources.has(entry.stream.sourceId) || !remoteAccessCurrent(deps, entry.snapshot)) continue;
      seenMediaSources.add(entry.stream.sourceId);
      const issued = tickets.issue({
        kind: "media-server",
        owner,
        sourceId: entry.stream.sourceId,
        libraryId: entry.libraryId,
        stableKey: entry.stream.stableKey,
        lookup: entry.lookup,
        scope: type,
      }, handedOut);
      if (!issued) continue;
      handedOut.add(issued.id);
      const text = mediaServerSourceText(entry, currentInstall);
      const url = `${base}/tv-addon/media/${issued.id}`;
      const safeText = (value: string) => safeSourceText(value, { url, behaviorHints: { filename: text.filename } }) ?? "";
      const subtitles = [];
      try {
        const sealedSource = deps.mediaResources.get(entry.stream.sourceId, owner.sid, "source").stream;
        for (const subtitle of sealedSource.subtitles ?? []) {
          if (subtitles.length >= TV_SUBTITLE_LIMIT) break;
          const subtitleIndex = openRemoteContent(subtitle.url)?.subtitleIndex;
          if (typeof subtitleIndex !== "number") continue;
          const language = normalizeLanguage(subtitle.lang);
          const issuedSubtitle = tickets.issue({
            kind: "media-server-subtitle",
            owner,
            sourceId: entry.stream.sourceId,
            libraryId: entry.libraryId,
            stableKey: entry.stream.stableKey,
            lookup: entry.lookup,
            subtitleIndex,
            language,
            scope: type,
          }, handedOut);
          if (!issuedSubtitle) continue;
          handedOut.add(issuedSubtitle.id);
          subtitles.push({
            id: issuedSubtitle.id,
            url: `${base}/tv-addon/subtitle/${issuedSubtitle.id}.vtt`,
            lang: stremioLanguage(language) ?? uiText("player.subtitles", deps.languageOf(install.id)),
          });
        }
      } catch {
        // A source no longer in the registry has no subtitle links to offer.
      }
      listed.push({
        name: safeText(text.name),
        title: safeText(text.title),
        description: safeText(text.title),
        url,
        behaviorHints: {
          filename: safeSourceText(text.filename, {
            url,
            behaviorHints: {
              filename: text.filename,
              ...(entry.stream.behaviorHints.videoSize === undefined ? {} : { videoSize: entry.stream.behaviorHints.videoSize }),
            },
          }) ?? text.filename,
          videoSize: entry.stream.behaviorHints.videoSize,
          ...libraryGroup(entry.libraryId, entry.stream.videoFacts?.heightPixels, lowestVersion),
          notWebReady: true,
        },
        ...(subtitles.length ? { subtitles } : {}),
      });
    }
    const currentProviders = new Map(store.addons().map((addon) => [addon.key, addon]));
    for (const item of usable) {
      if (!readAddonInstallationAccount(store, currentInstall, { addonKey: item.addonKey })) continue;
      const provider = currentProviders.get(item.addonKey);
      if (!provider || !provider.enabled || provider.role === "catalog"
        || askedProviders.get(item.addonKey) !== providerPrint(provider)) continue;
      const stream = ticketStream(item);
      if (!stream) continue;
      const issued = tickets.issue({ kind: "remote", owner, addonKey: item.addonKey, stream, scope: type }, handedOut);
      if (!issued) continue;
      handedOut.add(issued.id);
      const text = addonSourceText(item, provider.manifestUrl);
      const { filename } = text;
      const title = text.title ?? filename ?? "Stream";
      const bingeGroup = stream.behaviorHints?.bingeGroup;
      const videoHash = item.behaviorHints?.videoHash;
      listed.push({
        name: text.name,
        title,
        description: title,
        url: `${base}/tv-addon/media/${issued.id}`,
        behaviorHints: {
          filename,
          videoSize: item.behaviorHints?.videoSize,
          ...(typeof videoHash === "string" && OPENSUBTITLES_HASH.test(videoHash) ? { videoHash } : {}),
          ...(bingeGroup ? { bingeGroup: continuationGroup("addon", item.addonKey, bingeGroup) } : {}),
          notWebReady: true,
        },
      });
    }
    return sendJson(req, res, { streams: listed });
  }));

  const relistedSource = async (
    ticket: Pick<AddonMediaServerTicket, "owner" | "libraryId" | "stableKey" | "lookup">,
    user: UserRecord,
    owner: ResourceOwner,
    snapshot: RemoteAccessSnapshot,
  ): Promise<StreamItem | undefined> => {
    if (!mediaServerTv || !ticket.lookup || !ticket.stableKey) return undefined;
    const secret = user.secret;
    const authority: MediaServerAuthority = {
      actor: { id: user.id, secret },
      assertCurrent: () => {
        const current = eligibleInstallationAccount(deps, ticket.owner);
        if (!current || current.id !== user.id || current.secret !== secret || !remoteAccessCurrent(deps, snapshot)) {
          throw new ResourceError(404, "RESOURCE_NOT_FOUND");
        }
      },
    };
    const lookup = ticket.lookup;
    const streams = "item" in lookup
      ? await mediaServerTv.sources.list(authority, owner, ticket.libraryId, lookup.item)
      : await mediaServerTv.sources.matched(authority, owner, ticket.libraryId, lookup.type, lookup.match, undefined, lookup.hint);
    authority.assertCurrent();
    const found = streams.find((stream) => stream.kind === "remote" && stream.stableKey === ticket.stableKey);
    return found ? deps.mediaResources.get(found.sourceId, owner.sid, "source").stream : undefined;
  };

  /** The library title a client's id stands for, as the account sees it now. */
  const localTitleOf = async (viewer: Viewer, type: "movie" | "series", id: string): Promise<AddonLibraryTitle | undefined> => {
    const titles = await titlesFor(viewer).catch((): AddonLibraryTitle[] => []);
    const visible = visibility(viewer);
    return prepared(titles).find((row) => row.id === id && row.title.kind === type && visible(row.title))?.title;
  };

  /** The library file a position is kept under, for a title only the library can answer for. */
  const localPlay = async (
    viewer: Viewer,
    title: AddonLibraryTitle,
    numbers: { season: number; episode: number } | undefined,
  ): Promise<ProgressReport | undefined> => {
    const files = await titleFiles(title.key, viewer).catch((): Awaited<ReturnType<typeof titleFiles>> => []);
    const visible = visibility(viewer);
    const file = files.find((copy) => visible(copy)
      && (!numbers || (copy.season === numbers.season && copy.episode === numbers.episode)));
    return file && {
      key: `file:${file.key}`,
      path: file.key,
      title: playTitle(title.name, numbers),
    };
  };

  const playTitle = (name: string, numbers: { season: number; episode: number } | undefined): string =>
    numbers ? `${name} · S${numbers.season} · E${numbers.episode}` : name;

  /** What the app keeps a client's video id under, or nothing when the title is not known well
   *  enough to be shown again. */
  const playedTitle = async (
    install: UserRecord,
    type: "movie" | "series",
    id: string,
  ): Promise<ProgressReport | undefined> => {
    const viewer: Viewer = { id: install.id, role: install.role };
    const soff = type === "movie" ? /^soff:([A-Za-z0-9_-]{22})$/.exec(id) : ADDON_SOFF_EPISODE.exec(id);
    if (soff) {
      const title = await resolveSoff(viewer, soff[1]!, type).catch(() => undefined);
      return title && localPlay(viewer, title, type === "series"
        ? { season: Number(soff[2]), episode: Number(soff[3]) } : undefined);
    }
    const imdb = type === "movie" ? (ADDON_MOVIE_ID.test(id) ? [id, id] : null) : ADDON_SERIES_ID.exec(id);
    if (!imdb && !isAddonMetaId(id, metaPrefixes(install))) return undefined;
    const numbers = imdb && type === "series" ? { season: Number(imdb[2]), episode: Number(imdb[3]) } : undefined;
    if (imdb) {
      const local = await localTitleOf(viewer, type, imdb[1]!);
      // Also a title the library still knows by its TMDB id: its own rows are kept under that.
      if (local && (!mirroredAddons(install).length || local.catalogId !== imdb[1])) {
        const kept = await localPlay(viewer, local, numbers);
        if (kept) return kept;
      }
      // A child without catalogue browsing keeps only what its libraries hold.
      if (install.child && !install.catalogue) return undefined;
    }
    const signal = AbortSignal.timeout(ADDON_PLAYER_TITLE_DEADLINE_MS);
    const metaOf = (titleId: string) =>
      deps.titleMeta(type, titleId, deps.languageOf(install.id), viewer, signal).catch(() => null);
    const key = `${type}:${id}`;
    const previous = (store.userData(install.id).progress as Record<string, StoredProgress> | undefined)?.[key];
    const addonKeyOf = (titleId: string) => {
      // A title with an IMDb number belongs to no single addon.
      const owner = imdb ? undefined : ownerOfId(mirroredAddons(install), type, titleId);
      return owner ? { addonKey: owner.key } : {};
    };
    if (type === "movie" || numbers) {
      const titleId = imdb?.[1] ?? id;
      const meta = await metaOf(titleId);
      const name = meta?.name ?? (await localTitleOf(viewer, type, titleId))?.name
        ?? (type === "movie" ? previous?.title : previous?.series?.name);
      if (!name) return undefined;
      return {
        key,
        title: playTitle(name, numbers),
        ...addonKeyOf(titleId),
        ...(meta?.poster ? { poster: meta.poster } : {}),
        ...(numbers ? { series: { id: titleId, name, ...numbers } } : {}),
      };
    }
    // An addon numbers its episodes as it likes (`show:7`, `show:1:7`): only its own list says
    // which show an id belongs to and which episode of it that is.
    const parts = id.split(":");
    for (const seriesId of [parts.slice(0, -2).join(":"), parts.slice(0, -1).join(":")]) {
      if (!seriesId || !isAddonMetaId(seriesId, metaPrefixes(install))) continue;
      const meta = await metaOf(seriesId);
      const video = meta?.videos?.find((entry) => entry.id === id);
      const season = Number(video?.season ?? Number.NaN);
      const episode = Number(video?.episode ?? Number.NaN);
      if (!meta || !Number.isInteger(season) || !Number.isInteger(episode)) continue;
      return {
        key,
        title: playTitle(meta.name, { season, episode }),
        ...addonKeyOf(seriesId),
        ...(meta.poster ? { poster: meta.poster } : {}),
        series: { id: seriesId, name: meta.name, season, episode },
      };
    }
    return previous?.series && { key, title: previous.title, series: previous.series };
  };

  /** One playing of a title in a client. The client opens it at the position it remembers itself,
   *  which may be older than the app's, so nothing is written until playback has moved from there. */
  interface ClientPlay {
    base: number;
    last: number;
    lastAt: number;
    openedAt: number;
    moved: boolean;
    closed: boolean;
    /** What the app kept about the title when this play last looked. */
    kept?: string;
  }
  const playerClock = deps.playerClock ?? Date.now;
  const clientPlays = new Map<string, ClientPlay>();
  const openPlay = (playKey: string, base: number, moved: boolean, kept?: string, openedAt = playerClock()): ClientPlay => {
    const play = { base, last: base, lastAt: openedAt, openedAt, moved, closed: false, kept };
    clientPlays.delete(playKey);
    clientPlays.set(playKey, play);
    if (clientPlays.size > ADDON_PLAY_LIMIT) clientPlays.delete(clientPlays.keys().next().value!);
    return play;
  };
  /** What the app keeps about a title now. A change this link did not make is another device
   *  that went on with the title, finished it or forgot it. */
  const keptPrint = (userId: string, played: ProgressReport): string => {
    const data = store.userData(userId);
    const markers = data.watchedSeries as Record<string, WatchedMarker> | undefined;
    const finished = data.watchedTitles as Record<string, { finishedAt: string }> | undefined;
    return JSON.stringify([
      Object.entries((data.progress ?? {}) as Record<string, StoredProgress>)
        .filter(([key, row]) => key === played.key || (played.path && row.path === played.path)
          || (played.series && row.series?.id === played.series.id))
        .map(([key, row]) => [key, row.updatedAt]).sort(),
      markers?.[played.series?.id]?.updatedAt,
      finished?.[played.key]?.finishedAt,
    ]);
  };

  // One link's events are written in the order they came: a slow title lookup must not let the
  // start of a film overwrite the position it was stopped at.
  const eventQueues = new Map<string, Promise<unknown>>();
  const inOrder = <T>(sid: string, run: () => Promise<T>): Promise<T> => {
    const next = (eventQueues.get(sid) ?? Promise.resolve()).then(run, run);
    eventQueues.set(sid, next);
    const settled = () => { if (eventQueues.get(sid) === next) eventQueues.delete(sid); };
    next.then(settled, settled);
    return next;
  };

  app.get("/tv-addon/:bearer/player/:type/:id/:extra.json", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const bearer = String(req.params.bearer);
    const install = ADDON_BEARER.test(bearer) ? deps.actAsInstallation(req, bearer) : undefined;
    const sid = install && addonInstallationSid(install);
    if (!install || !sid) return notFound(res);
    const done = (success: boolean) => res.json({ success });
    // Express answers HEAD through this route too, and a check must not write.
    if (req.method !== "GET") return done(false);
    const type = String(req.params.type);
    const id = String(req.params.id);
    if ((type !== "movie" && type !== "series") || id.length > 300) return done(false);
    const extra = new URLSearchParams(req.path.slice(req.path.lastIndexOf("/") + 1, -".json".length));
    const action = extra.get("action");
    const seconds = (name: string) => {
      const value = extra.get(name) ?? "";
      return /^\d{1,10}$/.test(value) ? Number(value) / 1000 : 0;
    };
    const position = seconds("currentTime");
    const duration = seconds("duration");
    if (action !== "start" && action !== "pause" && action !== "stop") return done(false);
    if (!playerEvents.allow(sid)) {
      res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
      return res.status(429).json({ success: false });
    }
    if (store.prefs(install.id).trackProgress === false) return done(false);
    const recorded = await inOrder(sid, async () => {
      // A TV and a phone signed in to one Stremio account share the link, not the playing.
      const device = `${JSON.stringify(clientAddress(req))}\0${(req.get("user-agent") ?? "").slice(0, 300)}`;
      const playKey = `${sid}\0${type}\0${id}\0${device}`;
      const providers = providerSet(install);
      const played = await playedTitle(install, type, id);
      const current = readAddonInstallation(store, bearer);
      if (!played || !current || current.id !== install.id || !readAddonInstallationAccount(store, current)
        || providerSet(current) !== providers) {
        if (action === "start") openPlay(playKey, position, false);
        return false;
      }
      const kept = keptPrint(install.id, played);
      let play = clientPlays.get(playKey);
      if (action === "start" && (!play || play.closed || play.kept !== kept
        || (!play.moved && playerClock() - play.openedAt < ADDON_PLAYER_SETTLE_MS))) {
        openPlay(playKey, position, false, kept);
        return false;
      }
      // A pause or a stop with no start before it belongs to a film running since before a restart.
      if (!play) play = openPlay(playKey, position, true, kept);
      // Another device went on meanwhile: only what the TV plays from here on counts.
      else if (play.kept !== kept) play = openPlay(playKey, play.last, false, kept, play.lastAt);
      const elapsed = (playerClock() - play.openedAt) / 1000;
      // Right after opening, further than anybody could have watched is the client's own jump.
      if (!play.moved && elapsed * 1000 < ADDON_PLAYER_SETTLE_MS && !play.closed
        && Math.abs(position - play.base) > elapsed * 3 + PROGRESS_MIN_SECONDS) play.base = position;
      play.last = position;
      play.lastAt = playerClock();
      play.moved ||= Math.abs(position - play.base) >= PROGRESS_MIN_SECONDS;
      if (action === "stop") play.closed = true;
      // The very beginning is not worth keeping, and a seek near the end is not a film watched
      // to the end: only leaving it there is.
      if (!play.moved || !(duration > 0) || position < PROGRESS_MIN_SECONDS) return false;
      if (action !== "stop" && position / duration > PROGRESS_DONE) return false;
      await deps.recordProgress(req, { ...played, position, duration, final: action === "stop" }, { trackers: false, inheritAddon: false });
      play.kept = keptPrint(install.id, played);
      return true;
    });
    done(recorded);
  }));

  app.get("/tv-addon/media/:ticket", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const ticketId = String(req.params.ticket);
    const ticket = tickets.get(ticketId);
    if (!ticket) return mediaNotFound(res);
    const ticketAccount = deps.addonUse ? findUserById(store.users(), ticket.owner.userId) : undefined;
    if (ticketAccount) deps.addonUse!.note(ticketAccount, clientAddress(req), ticket.owner.sid);
    if (ticket.kind === "media-server") {
      if (!mediaServerTv) return mediaNotFound(res);
      const user = eligibleInstallationAccount(deps, ticket.owner);
      const snapshot = user ? remoteAccessSnapshot(deps, user, ticket.libraryId) : undefined;
      if (!user || !snapshot) return mediaNotFound(res);
      const base = addonBaseUrl(req);
      if (!base) return mediaNotFound(res);
      const owner: ResourceOwner = {
        userId: user.id,
        sid: ticket.owner.sid,
        // The sealed media-server source refuses an owner that outlives the one it was sealed
        // for, and the ticket is issued a moment after that owner was made.
        expiresAt: Math.min(ticket.expiresAt, ticket.owner.expiresAt),
      };
      const liveFor = (stream: StreamItem) => (): boolean => {
        if (!remoteAccessCurrent(deps, snapshot)) return false;
        try {
          mediaServerTv.sources.assertCurrent(stream, owner);
          return true;
        } catch {
          return false;
        }
      };
      const opened = ticket.opened;
      if (opened) {
        try {
          const resource = deps.mediaResources.get(opened.resourceId, ticket.owner.sid, "media");
          if (!liveFor(resource.stream)()) return mediaNotFound(res);
          deps.airplayAccess.keep(opened.playbackId, owner, opened.resourceId, liveFor(resource.stream));
          res.setHeader("cache-control", "private, no-store");
          res.status(302).setHeader("location", deps.airplayAccess.url(
            opened.playbackId,
            `${base}/api/media/${opened.resourceId}`,
          )).end();
          return;
        } catch {
          delete ticket.opened;
        }
      }
      let source: StreamItem | undefined;
      try {
        source = deps.mediaResources.get(ticket.sourceId, ticket.owner.sid, "source").stream;
      } catch {
        // The listed source lives half an hour and the ticket twelve: a chooser left open
        // finds the same version again, asked for as the account stands now.
        source = await relistedSource(ticket, user, owner, snapshot).catch(() => undefined);
      }
      if (!source) return mediaNotFound(res);
      const live = liveFor(source);
      if (!live()) return mediaNotFound(res);
      const { resourceId } = deps.mediaResources.mediaStream(source, owner);
      const playbackId = `addon-${resourceId}`;
      ticket.opened = { resourceId, playbackId };
      deps.airplayAccess.create(playbackId, owner, resourceId, live);
      deps.countPlayback?.(playbackId, user, { stream: source });
      res.setHeader("cache-control", "private, no-store");
      res.status(302).setHeader("location", deps.airplayAccess.url(playbackId, `${base}/api/media/${resourceId}`)).end();
      return;
    }
    if (ticket.kind === "remote") {
      const user = remoteAccount(deps, ticket.owner, ticket.addonKey);
      if (!user) return mediaNotFound(res);
      const base = addonBaseUrl(req);
      if (!base) return mediaNotFound(res);
      const owner: ResourceOwner = {
        userId: user.id,
        sid: ticket.owner.sid,
        expiresAt: Math.min(ticket.expiresAt, Date.now() + 12 * 60 * 60_000),
      };
      const live = () => Boolean(remoteAccount(deps, owner, ticket.addonKey));
      const opened = ticket.opened;
      if (opened) {
        let resourceIsLive = false;
        try {
          deps.mediaResources.get(opened.resourceId, ticket.owner.sid, "media");
          resourceIsLive = true;
        } catch {
          delete ticket.opened;
        }
        if (resourceIsLive) {
          deps.airplayAccess.keep(opened.playbackId, owner, opened.resourceId, live);
          deps.countPlayback?.(opened.playbackId, user, { stream: ticket.stream });
          res.setHeader("cache-control", "private, no-store");
          res.status(302).setHeader("location", deps.airplayAccess.url(
            opened.playbackId,
            `${base}/api/media/${opened.resourceId}`,
          )).end();
          return;
        }
      }
      const { resourceId } = deps.mediaResources.mediaStream(ticket.stream, owner);
      const playbackId = `addon-${resourceId}`;
      ticket.opened = { resourceId, playbackId };
      deps.airplayAccess.create(playbackId, owner, resourceId, live);
      deps.countPlayback?.(playbackId, user, { stream: ticket.stream });
      res.setHeader("cache-control", "private, no-store");
      res.status(302).setHeader("location", deps.airplayAccess.url(playbackId, `${base}/api/media/${resourceId}`)).end();
      return;
    }
    if (ticket.kind !== "local") return mediaNotFound(res);
    const before = installationAccount(deps, ticket.owner, ticket.libraryId);
    if (!before) return mediaNotFound(res);
    const viewer: Viewer = { id: before.id, role: before.role };
    const target = await libraryTarget(ticket.key, viewer).catch(() => undefined);
    const info = target ? await stat(target).catch(() => undefined) : undefined;
    if (!target || !info?.isFile()) return mediaNotFound(res);
    const live = readableCopy(deps, ticket.owner, ticket.key, ticket.libraryId);
    if (!live || tickets.get(ticketId) !== ticket) return mediaNotFound(res);
    trackMedia(ticket.owner, res, undefined, { libraryId: ticket.libraryId });
    deps.countPlayback?.(`addon-${ticketId}`, before, { file: target }, res);
    // The sweeps reach a library or an account; this reaches every other loss, such as a
    // hidden folder or a newly mandatory two-factor setup, while a long film is still playing.
    const watchdog = setInterval(() => {
      // Eviction only frees room for new links; an open transfer ends on lost access or expiry.
      if (!readableCopy(deps, ticket.owner, ticket.key, ticket.libraryId) || tickets.expired(ticket)) res.destroy();
    }, deps.transferCheckMs ?? ADDON_TRANSFER_CHECK_MS);
    watchdog.unref();
    res.once("close", () => clearInterval(watchdog));
    res.sendFile(target, {
      acceptRanges: true,
      cacheControl: false,
      dotfiles: "deny",
      etag: false,
      lastModified: false,
    }, (error) => {
      if (!error) return;
      if (!res.headersSent) {
        if ((error as { status?: unknown }).status === 416) {
          res.setHeader("content-range", `bytes */${info.size}`);
          return void res.status(416).end();
        }
        return mediaNotFound(res);
      }
      if (!res.destroyed) res.destroy();
    });
  }));

  app.get("/tv-addon/subtitle/:file", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const file = String(req.params.file);
    if (!file.endsWith(".vtt")) return notFound(res);
    const ticketId = file.slice(0, -4);
    const ticket = tickets.get(ticketId);
    if (!ticket || (ticket.kind !== "subtitle" && ticket.kind !== "media-server-subtitle")) return notFound(res);

    if (ticket.kind === "media-server-subtitle") {
      if (!mediaServerTv) return notFound(res);
      if (!sourceLookups.allow(ticket.owner.sid)) {
        res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
        return res.status(429).end();
      }
      const user = eligibleInstallationAccount(deps, ticket.owner);
      const snapshot = user ? remoteAccessSnapshot(deps, user, ticket.libraryId) : undefined;
      if (!user || !snapshot) return notFound(res);
      const owner: ResourceOwner = {
        userId: user.id,
        sid: ticket.owner.sid,
        expiresAt: Math.min(ticket.expiresAt, ticket.owner.expiresAt),
      };
      let source: StreamItem | undefined;
      try {
        source = deps.mediaResources.get(ticket.sourceId, ticket.owner.sid, "source").stream;
      } catch {
        source = await relistedSource(ticket, user, owner, snapshot).catch(() => undefined);
      }
      if (!source) return notFound(res);
      const subtitle = source.subtitles?.find((entry) =>
        openRemoteContent(entry.url)?.subtitleIndex === ticket.subtitleIndex);
      if (!subtitle) return notFound(res);
      const disconnect = new AbortController();
      res.once("close", () => disconnect.abort());
      let asset: { bytes: Uint8Array; contentType: string };
      try {
        asset = await mediaServerTv.sources.readSubtitle({ url: subtitle.url }, owner, disconnect.signal);
      } catch {
        return notFound(res);
      }
      const current = remoteAccessCurrent(deps, snapshot);
      const eligible = eligibleInstallationAccount(deps, ticket.owner);
      if (!current || current.id !== user.id || !eligible || eligible.id !== user.id || tickets.get(ticketId) !== ticket) {
        return notFound(res);
      }
      const text = subtitleVtt(asset.bytes, ticket.language);
      res.setHeader("content-type", "text/vtt; charset=utf-8");
      res.setHeader("x-content-type-options", "nosniff");
      res.send(text);
      return;
    }

    const before = installationAccount(deps, ticket.owner, ticket.libraryId);
    if (!before) return notFound(res);
    const viewer: Viewer = { id: before.id, role: before.role };
    const target = await libraryTarget(ticket.key, viewer).catch(() => undefined);
    if (!target) return notFound(res);
    // The target is already a real path, so its last part is never a link: opening without
    // following one keeps a file swapped for a link after the check from being read.
    const bytes = await readSubtitleFile(target);
    if (!bytes) return notFound(res);
    const text = subtitleVtt(bytes, ticket.language);

    if (!readableCopy(deps, ticket.owner, ticket.key, ticket.libraryId) || tickets.get(ticketId) !== ticket) {
      return notFound(res);
    }
    res.setHeader("content-type", "text/vtt; charset=utf-8");
    res.setHeader("x-content-type-options", "nosniff");
    res.send(text);
  }));

  app.use("/tv-addon", (_req, res) => {
    res.setHeader("cache-control", "private, no-store");
    res.status(404).json({ error: "Not found." });
  });
}
