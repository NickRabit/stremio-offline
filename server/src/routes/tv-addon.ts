import type express from "express";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import {
  addonInstallationSid,
  issueAddonInstallation,
  readAddonInstallation,
  readAddonInstallationAccount,
  revokeAddonInstallation,
} from "../addon-installation.js";
import { allowedAddons, orderedForUser, orderFor, streams as addonStreams } from "../addons.js";
import type { AirPlayAccess } from "../airplay-access.js";
import { build } from "../build.js";
import { AppError } from "../errors.js";
import {
  libraryFor,
  libraryVisible,
  parseLibraryPath,
  posixBase,
  visibleLibraries,
  type LibraryRecord,
  type Viewer,
} from "../libraries.js";
import { ResourceError, safeSourceText, type MediaResources, type ResourceOwner } from "../media-resources.js";
import { ForbiddenError } from "../roles.js";
import type { AddonRecord, StreamItem } from "../types.js";
import { findUserById, twoFactorSetupRequired, USER_ID, type UserRecord } from "../users.js";
import { asyncRoute, type RouteContext } from "./context.js";

const ADDON_MOVIE_ID = /^tt\d{1,10}$/;
const ADDON_SERIES_ID = /^(tt\d{1,10}):(\d{1,4}):(\d{1,4})$/;
const ADDON_SOFF_MOVIE = /^soff:[A-Za-z0-9_-]{22}$/;
const ADDON_SOFF_EPISODE = /^soff:([A-Za-z0-9_-]{22}):(\d{1,4}):(\d{1,4})$/;
const ADDON_IMAGE_TITLE = /^[A-Za-z0-9_-]{22}$/;
const ADDON_IMAGE_SIGNATURE = /^[A-Za-z0-9_-]{32}$/;
const ADDON_TICKET_ID = /^[A-Za-z0-9_-]{43}$/;
const ADDON_BEARER = /^usr_[a-f0-9]{8}\.[A-Za-z0-9_-]{43}$/;
const ADDON_TICKET_TTL_MS = 12 * 60 * 60_000;
const ADDON_TICKET_LIMIT = 10_000;
const ADDON_TICKET_INSTALLATION_LIMIT = 1_000;
const ADDON_LOOKUP_WINDOW_MS = 60_000;
const ADDON_LOOKUP_LIMIT = 120;
const ADDON_TRANSFER_CHECK_MS = 5_000;
const ADDON_TITLE_CACHE_MS = 30_000;
const ADDON_TITLE_CACHE_LIMIT = 200;
const ADDON_HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;

export interface AddonLocalCopy {
  key: string;
  libraryId: string;
  size: number;
  modified: string;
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

export interface AddonRemoteTicket extends AddonTicketBase {
  kind: "remote";
  addonKey: string;
  stream: StreamItem;
  opened?: { resourceId: string; playbackId: string };
}

export type AddonMediaTicket = AddonLocalTicket | AddonRemoteTicket;
type AddonTicketInput =
  | Omit<AddonLocalTicket, "issuedAt" | "expiresAt">
  | Omit<AddonRemoteTicket, "issuedAt" | "expiresAt">;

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
    return ticket.kind === "local"
      ? `${ticket.owner.sid}\0${ticket.libraryId}\0${ticket.key}`
      : `${ticket.owner.sid}\0addon:${ticket.addonKey}\0${createHash("sha256")
        .update(JSON.stringify([ticket.stream.url, ticket.stream.behaviorHints?.proxyHeaders ?? null]))
        .digest("base64url")}`;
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

export interface TvAddonDeps extends RouteContext {
  libraryTarget(value: string, viewer: Viewer | undefined): Promise<string>;
  nestedHidden(library: LibraryRecord, relative: string, viewer: Viewer | undefined): boolean;
  /** `nestedHidden` for one library with the carve-outs worked out once, for whole listings. */
  nestedHiddenTest?(library: LibraryRecord, viewer: Viewer): (relative: string) => boolean;
  localCopies(type: string, id: string, viewer: Viewer): Promise<AddonLocalCopy[]>;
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
  remoteStreams?(addons: AddonRecord[], type: string, id: string, signal?: AbortSignal): Promise<StreamItem[]>;
  mediaResources: Pick<MediaResources, "mediaStream" | "get">;
  airplayAccess: Pick<AirPlayAccess, "create" | "keep" | "url">;
  lookups?: AddonLookupLimiter;
  transferCheckMs?: number;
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

/** The request's own host, never a forwarded host or a caller-supplied return address. */
const requestBase = (req: express.Request): string | undefined => {
  const host = req.get("host");
  if (!host || !ADDON_HOST.test(host)) return undefined;
  const protocol = req.protocol === "https" || (req.socket as { encrypted?: boolean } | undefined)?.encrypted ? "https" : "http";
  try {
    const url = new URL(`${protocol}://${host}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return undefined;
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

const ADDON_DESCRIPTION = "Local films and episodes, and the sources of your addons, from Stremio Offline.";

const manifestCatalogs = (libraries: LibraryRecord[]) => libraries.flatMap((library) => {
  const types = library.type === "mixed" ? ["movie", "series"] as const : [library.type] as const;
  return types.map((type) => ({
    type,
    id: `lib.${library.id}.${type}`,
    name: library.name,
    extra: [{ name: "search" }, { name: "skip" }],
  }));
});

/**
 * The version follows the app's own, so a release tag and what Stremio shows under the addon
 * cannot drift apart. The logo is the app's PNG icon (some clients fetch it server-side and do
 * not draw an SVG), addressed through the URL the TV actually reached us on.
 */
const manifestFor = (libraries: LibraryRecord[], base: string | undefined) => ({
  id: "community.stremio-offline.local",
  version: build.version,
  name: "Stremio Offline",
  description: ADDON_DESCRIPTION,
  ...(base ? { logo: `${base}/icon-512.png` } : {}),
  resources: [
    "catalog",
    { name: "meta", types: ["movie", "series"], idPrefixes: ["soff:"] },
    { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "soff:"] },
  ],
  types: ["movie", "series"],
  catalogs: manifestCatalogs(libraries),
  idPrefixes: ["tt", "soff:"],
  behaviorHints: { configurable: false },
});

const titleHash = (key: string) =>
  createHash("sha256").update(`stremio-offline/tv-title\0${key}`).digest("base64url").slice(0, 22);

const imageSignature = (user: UserRecord, h: string, role: "poster" | "background"): string | undefined => {
  const sid = addonInstallationSid(user);
  if (!sid) return undefined;
  return createHmac("sha256", user.secret).update(`${sid}\0${h}\0${role}`).digest("base64url").slice(0, 32);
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
    trackMedia, tickets, stopOwnedPlayback,
  } = deps;
  const lookups = deps.lookups ?? new AddonLookupLimiter();
  const loadRemoteStreams = deps.remoteStreams
    ?? ((addons, type, id, signal) => addonStreams(addons, type, id, undefined, true, signal));
  const titleCache = new Map<string, {
    expiresAt: number;
    titles: Promise<AddonLibraryTitle[]>;
  }>();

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
    sendState(res, Boolean(subject.addonInstallationDigest));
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
    "/tv-addon/image/:userId/:title/:role/:file",
    "/tv-addon/media/:ticket",
  ], (_req, res) => {
    addonHeaders(res);
    res.status(204).end();
  });

  app.get("/tv-addon/:bearer/manifest.json", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const bearer = String(req.params.bearer);
    const install = ADDON_BEARER.test(bearer) ? readAddonInstallation(store, bearer) : undefined;
    if (!install) return notFound(res);
    const viewer: Viewer = { id: install.id, role: install.role };
    res.json(manifestFor(catalogLibraries(viewer), addonBaseUrl(req)));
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
    const catalog = /^lib\.(lib_[0-9a-f]{8})\.(movie|series)$/.exec(catalogId);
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
    const rawExtra = req.params.extra === undefined ? "" : rawLast.slice(0, -5);
    const extra = new URLSearchParams(rawExtra);
    const rawSkip = extra.get("skip") ?? "";
    const skip = /^\d+$/.test(rawSkip) && Number(rawSkip) <= 100_000 ? Number(rawSkip) : 0;
    const search = extra.get("search") ?? "";
    const foldedQuery = foldSearch(search.trim());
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
    return res.json({ metas });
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
    if ((type !== "movie" && type !== "series") || !ADDON_SOFF_MOVIE.test(id)) return res.json({ meta: null });
    const installationSid = addonInstallationSid(install);
    if (!installationSid) return notFound(res);
    if (!lookups.allow(installationSid)) {
      res.setHeader("retry-after", String(Math.ceil(ADDON_LOOKUP_WINDOW_MS / 1000)));
      return res.status(429).json({ meta: null });
    }
    const base = addonBaseUrl(req);
    if (!base) return res.json({ meta: null });
    const viewer: Viewer = { id: install.id, role: install.role };
    const title = await resolveSoff(viewer, id.slice(5), type).catch(() => undefined);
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
    return res.json({ meta: {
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

  app.get("/tv-addon/:bearer/stream/:type/:file", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const bearer = String(req.params.bearer);
    const type = String(req.params.type);
    const file = String(req.params.file);
    const install = ADDON_BEARER.test(bearer) ? readAddonInstallation(store, bearer) : undefined;
    if (!install) return notFound(res);
    if (!file.endsWith(".json")) return res.json({ streams: [] });
    const id = file.slice(0, -5);
    if (type !== "movie" && type !== "series") return res.json({ streams: [] });
    const soffMovie = type === "movie" ? ADDON_SOFF_MOVIE.test(id) : false;
    const soffEpisode = type === "series" ? ADDON_SOFF_EPISODE.exec(id) : null;
    if (type === "movie" ? !ADDON_MOVIE_ID.test(id) && !soffMovie : !ADDON_SERIES_ID.test(id) && !soffEpisode) {
      return res.json({ streams: [] });
    }
    const installationSid = addonInstallationSid(install);
    if (!installationSid) return notFound(res);
    if (!lookups.allow(installationSid)) {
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
        return target && info?.isFile() ? { copy, size: info.size } : undefined;
      }));
      return checked.filter((item): item is { copy: AddonLocalCopy; size: number } => item !== undefined);
    };

    // The local copies and the addons are asked side by side: a slow addon must not add up
    // with a slow NAS disk, and copies are checked on disk in parallel for the same reason.
    const localLookup = soffMovie || soffEpisode
      ? (async () => {
        const match = soffEpisode ?? /^soff:(.*)$/.exec(id)!;
        const title = await resolveSoff(viewer, match[1]!, type).catch(() => undefined);
        if (!title) return [];
        const files = await titleFiles(title.key, viewer)
          .catch((): Array<AddonLocalCopy & { season?: number; episode?: number }> => []);
        const selected = soffEpisode
          ? files.filter((copy) => copy.season === Number(soffEpisode[2]) && copy.episode === Number(soffEpisode[3]))
          : files;
        return checkedCopies(selected);
      })()
      : (async () => checkedCopies(await localCopies(type, id, viewer).catch((): AddonLocalCopy[] => [])))();
    const remoteLookup = soffMovie || soffEpisode
      ? Promise.resolve([])
      : install.child && !install.catalogue
        ? Promise.resolve([])
        : loadRemoteStreams(
          orderedForUser(
            allowedAddons(store.addons(), viewer),
            orderFor(install, (userId) => store.userData(userId).addonOrder),
          ).filter((addon) => !addon.manifestUrl.includes("/tv-addon/")),
          type,
          id,
          disconnect.signal,
        ).catch((): StreamItem[] => []);
    const [candidates, items] = await Promise.all([localLookup, remoteLookup]);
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
    for (const { copy, size } of candidates) {
      if (!readableCopy(deps, owner, copy.key, copy.libraryId)) continue;
      const issued = tickets.issue({ kind: "local", owner, libraryId: copy.libraryId, key: copy.key, scope: type }, handedOut);
      if (!issued) continue;
      handedOut.add(issued.id);
      const url = `${base}/tv-addon/media/${issued.id}`;
      const filename = safeName(posixBase(copy.key), copy.key) ?? "Local media";
      const notWebReady = !url.startsWith("https://") || !/\.(?:mp4|m4v)$/i.test(filename);
      listed.push({
        name: "Stremio Offline",
        title: filename,
        url,
        behaviorHints: {
          filename,
          videoSize: size,
          ...(notWebReady ? { notWebReady: true } : {}),
        },
      });
    }
    for (const item of usable) {
      if (!readAddonInstallationAccount(store, currentInstall, { addonKey: item.addonKey })) continue;
      const issued = tickets.issue({ kind: "remote", owner, addonKey: item.addonKey, stream: item, scope: type }, handedOut);
      if (!issued) continue;
      handedOut.add(issued.id);
      const filename = safeSourceText(item.behaviorHints?.filename, item);
      listed.push({
        name: safeSourceText(item.addonName, item) ?? "Stremio Offline",
        title: safeSourceText(item.title ?? item.name, item) ?? filename ?? "Stream",
        url: `${base}/tv-addon/media/${issued.id}`,
        behaviorHints: {
          filename,
          videoSize: item.behaviorHints?.videoSize,
          notWebReady: true,
        },
      });
    }
    return res.json({ streams: listed });
  }));

  app.get("/tv-addon/media/:ticket", asyncRoute(async (req, res) => {
    addonHeaders(res);
    const ticketId = String(req.params.ticket);
    const ticket = tickets.get(ticketId);
    if (!ticket) return notFound(res);
    if (ticket.kind === "remote") {
      const user = remoteAccount(deps, ticket.owner, ticket.addonKey);
      if (!user) return notFound(res);
      const base = addonBaseUrl(req);
      if (!base) return notFound(res);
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
    const before = installationAccount(deps, ticket.owner, ticket.libraryId);
    if (!before) return notFound(res);
    const viewer: Viewer = { id: before.id, role: before.role };
    const target = await libraryTarget(ticket.key, viewer).catch(() => undefined);
    const info = target ? await stat(target).catch(() => undefined) : undefined;
    if (!target || !info?.isFile()) return notFound(res);
    const live = readableCopy(deps, ticket.owner, ticket.key, ticket.libraryId);
    if (!live || tickets.get(ticketId) !== ticket) return notFound(res);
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
        return notFound(res);
      }
      if (!res.destroyed) res.destroy();
    });
  }));

  app.use("/tv-addon", (_req, res) => {
    res.setHeader("cache-control", "private, no-store");
    res.status(404).json({ error: "Not found." });
  });
}
