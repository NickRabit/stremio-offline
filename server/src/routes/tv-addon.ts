import type express from "express";
import { createHash, randomBytes } from "node:crypto";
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
import { AppError } from "../errors.js";
import {
  libraryFor,
  libraryVisible,
  parseLibraryPath,
  posixBase,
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
const ADDON_TICKET_ID = /^[A-Za-z0-9_-]{43}$/;
const ADDON_BEARER = /^usr_[a-f0-9]{8}\.[A-Za-z0-9_-]{43}$/;
const ADDON_TICKET_TTL_MS = 12 * 60 * 60_000;
const ADDON_TICKET_LIMIT = 10_000;
const ADDON_TICKET_INSTALLATION_LIMIT = 1_000;
const ADDON_LOOKUP_WINDOW_MS = 60_000;
const ADDON_LOOKUP_LIMIT = 120;
const ADDON_TRANSFER_CHECK_MS = 5_000;
const ADDON_HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/i;

export interface AddonLocalCopy {
  key: string;
  libraryId: string;
  size: number;
  modified: string;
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
  localCopies(type: string, id: string, viewer: Viewer): Promise<AddonLocalCopy[]>;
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

const manifest = {
  id: "community.stremio-offline.local",
  version: "1.0.0",
  name: "Stremio Offline",
  description: "Local films and episodes, and the sources of your addons, from Stremio Offline.",
  resources: [{ name: "stream", types: ["movie", "series"], idPrefixes: ["tt"] }],
  types: ["movie", "series"],
  catalogs: [],
  idPrefixes: ["tt"],
};

export function registerTvAddonRoutes(app: express.Application, deps: TvAddonDeps): void {
  const { store, currentUser, libraryTarget, localCopies, trackMedia, tickets, stopOwnedPlayback } = deps;
  const lookups = deps.lookups ?? new AddonLookupLimiter();
  const loadRemoteStreams = deps.remoteStreams
    ?? ((addons, type, id, signal) => addonStreams(addons, type, id, undefined, true, signal));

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
    "/tv-addon/:bearer/stream/:type/:file",
    "/tv-addon/media/:ticket",
  ], (_req, res) => {
    addonHeaders(res);
    res.status(204).end();
  });

  app.get("/tv-addon/:bearer/manifest.json", (req, res) => {
    addonHeaders(res);
    const bearer = String(req.params.bearer);
    if (!ADDON_BEARER.test(bearer) || !readAddonInstallation(store, bearer)) return notFound(res);
    res.json(manifest);
  });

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
    if (type === "movie" ? !ADDON_MOVIE_ID.test(id) : !ADDON_SERIES_ID.test(id)) return res.json({ streams: [] });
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

    // The local copies and the addons are asked side by side: a slow addon must not add up
    // with a slow NAS disk, and copies are checked on disk in parallel for the same reason.
    const localLookup = (async () => {
      const copies = await localCopies(type, id, viewer).catch((): AddonLocalCopy[] => []);
      const checked = await Promise.all(copies.map(async (copy) => {
        if (!readableCopy(deps, owner, copy.key, copy.libraryId)) return undefined;
        const target = await libraryTarget(copy.key, viewer).catch(() => undefined);
        const info = target ? await stat(target).catch(() => undefined) : undefined;
        return target && info?.isFile() ? { copy, size: info.size } : undefined;
      }));
      return checked.filter((item): item is { copy: AddonLocalCopy; size: number } => item !== undefined);
    })();
    const remoteLookup = install.child && !install.catalogue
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
