import type express from "express";
import { AppError } from "../errors.js";
import { requestIsAway } from "../home-network.js";
import { IMAGE_FROM_HEADER, askedSurface, imageSurface, logPoster } from "../image-stats.js";
import { log } from "../logger.js";
import { ResourceError } from "../media-resources.js";
import { ForbiddenError } from "../roles.js";
import { normalizeMediaServerUrl } from "../media-server-security.js";
import { MEDIA_SERVER_LIMITS, MediaServerError, isMediaServerError } from "../media-server-types.js";
import { REMOTE_IMAGE_CACHE_CONTROL, type MediaServerAuthority, type MediaServerManager } from "../media-server-manager.js";
import { composeMosaic, MosaicCache, mosaicShape } from "../mosaic.js";
import type { MediaServerMoves } from "../media-server-moves.js";
import type { MediaServerDeletions } from "../media-server-delete.js";
import type { MediaServerMatching } from "../media-server-match-title.js";
import type { MediaServerPersonal, RemoteCards } from "../media-server-personal.js";
import { readPlaybackReport, type MediaServerPlaybackReporter } from "../media-server-playing.js";
import type { MediaServerSources } from "../media-server-sources.js";
import type { ResourceOwner } from "../media-resources.js";
import type { LibraryCandidateSource } from "../library-candidates.js";
import { RemoteItemMatcher } from "../remote-item-match.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface MediaServersDeps extends RouteContext {
  mediaServers: MediaServerManager;
  /** Composed fans: one picture per tile that stands for several films. */
  mosaics: MosaicCache;
  /** Composition is replaceable so a route test can hold it at the guard boundary. */
  mosaicComposer?: typeof composeMosaic;
  mediaSources: MediaServerSources;
  remotePersonal: MediaServerPersonal;
  deletions: MediaServerDeletions;
  moves: MediaServerMoves;
  matching: MediaServerMatching;
  playbackReports: MediaServerPlaybackReporter;
  ownerOf(req: express.Request): ResourceOwner;
  libraryCandidates: LibraryCandidateSource;
  language(): string;
  remoteMatchTimeoutMs?: number;
  /** Whether this device writes for its account; in a party only one of them does. */
  partyRecorder?: (req: express.Request) => { record: boolean; final: boolean };
}

/** Fixed English text for every mapped failure. The internal message is never forwarded: a
 *  provider or a bug must not be able to place its own text in an API response. */
const TEXTS = Object.freeze({
  invalidRequest: "The request was not understood.",
  libraryNotFound: "The library was not found.",
  busy: "The media server is busy. Try again shortly.",
  unavailable: "The media server is unavailable.",
  login: "The media-server connection needs an administrator to sign in again.",
  key: "The media-server secret key is unavailable.",
  stale: "The media-server configuration changed. Try again.",
  identity: "The media-server identity changed. Recreate the connection.",
  restricted: "This media-server account has unsupported restrictions.",
  playbackNotAllowed: "The media-server account is not allowed to play this item.",
  noCompatibleStream: "The media server has no compatible direct-play stream for this item.",
  changeNotAllowed: "The media server does not let the connected account change titles.",
  deleteNotAllowed: "The media server does not let the connected account delete this title.",
  deleteUnclear: "It cannot be told what the media server would delete, so nothing was deleted.",
  deleteSharedFolder: "The media server would delete the whole folder, and other titles are in it. Nothing was deleted.",
  bitrateLimit: "This file is above the streaming bitrate limit of the media-server account. Download it instead.",
});

/** A bound on how long a client is told to wait. Both ends of the range are clamped so the
 *  seconds value is always a usable, finite one. */
const withRetryAfter = (text: string, key: string, retryAfterMs: number | undefined): AppError => {
  const error = new AppError(text, key, 429);
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    (error as { retryAfterMs?: number }).retryAfterMs = Math.min(300_000, Math.max(1_000, retryAfterMs));
  }
  return error;
};

/** The single place an internal failure becomes a sentence and a status. Every declared code
 *  maps to a fixed key; an unknown one falls back to a plain 502 rather than leaking a raw
 *  status or message. An upstream 401 becomes a local 502, never a session 401. */
export const toHttpError = (error: MediaServerError): AppError => {
  if (error.message === "The Plex Media Server is too old.") {
    return new AppError("The media server is too old. Update it and try again.", "err.mediaServerTooOld", 403);
  }
  if (error.message === "The Plex server lets this address in without sign-in.") {
    return new AppError(
      "The media server lets this address in without sign-in. Remove it from the server's list of networks allowed without authorisation.",
      "err.mediaServerOpenAccess",
      403,
    );
  }
  if (error.message === "The Plex sign-in code expired. Start again.") {
    return new AppError("The sign-in code expired. Start again.", "err.plexSignInExpired", 410);
  }
  if (error.message === "Sign in with the account that owns the server.") {
    return new AppError("Sign in with the account that owns the server.", "err.plexNotOwner", 403);
  }
  switch (error.code) {
    case "invalid-input":
      return new AppError(TEXTS.invalidRequest, "err.invalidRequest", 400);
    case "not-found":
    case "forbidden":
      return new AppError(TEXTS.libraryNotFound, "err.libraryNotFound", 404);
    case "busy":
    case "rate-limited":
      return withRetryAfter(TEXTS.busy, "err.mediaServerBusy", error.retryAfterMs);
    case "stale-generation":
      return new AppError(TEXTS.stale, "err.mediaServerStale", 409);
    case "identity-changed":
      return new AppError(TEXTS.identity, "err.mediaServerIdentity", 409);
    case "unsupported-policy":
      return new AppError(TEXTS.restricted, "err.mediaServerRestricted", 403);
    case "playback-not-allowed":
      return new AppError(TEXTS.playbackNotAllowed, "err.mediaServerPlaybackNotAllowed", 403);
    case "no-compatible-stream":
      return new AppError(TEXTS.noCompatibleStream, "err.mediaServerNoCompatibleStream", 422);
    case "bitrate-limit":
      return new AppError(TEXTS.bitrateLimit, "err.mediaServerBitrateLimit", 403);
    case "change-not-allowed":
      return new AppError(TEXTS.changeNotAllowed, "err.remoteChangeNotAllowed", 403);
    case "delete-not-allowed":
      return new AppError(TEXTS.deleteNotAllowed, "err.remoteDeleteNotAllowed", 403);
    case "delete-unclear":
      return new AppError(TEXTS.deleteUnclear, "err.remoteDeleteUnclear", 409);
    case "delete-shared-folder":
      return new AppError(TEXTS.deleteSharedFolder, "err.remoteDeleteSharedFolder", 409);
    case "authentication-required":
      return new AppError(TEXTS.login, "err.mediaServerLogin", 502);
    case "secret-key-unavailable":
    case "secret-unavailable":
      return new AppError(TEXTS.key, "err.mediaServerKey", 503);
    case "closed":
    case "cancelled":
      return new AppError(TEXTS.unavailable, "err.mediaServerUnavailable", 503);
    case "timeout":
    case "unavailable":
    case "invalid-response":
    case "response-too-large":
    case "unsafe-address":
      return new AppError(TEXTS.unavailable, "err.mediaServerUnavailable", 502);
    default:
      return new AppError(TEXTS.unavailable, "err.mediaServerUnavailable", 502);
  }
};

/** While adding a server or signing in to it again, the administrator can fix the address or the
 *  password in the same form, so those refusals say what is wrong instead of reading as an outage. */
const setupError = (error: unknown, input: unknown): unknown => {
  if (!(error instanceof MediaServerError)) return error;
  if (error.code === "authentication-required" && typeof (input as { password?: unknown } | null)?.password === "string") {
    return new AppError("Wrong username or password.", "err.badCredentials", 400);
  }
  if (error.code === "unsafe-address") {
    return new AppError("That address is on the local network or this computer. Allow it in the form and try again.", "err.mediaServerAddressNotAllowed", 400);
  }
  const url = (input as { baseUrl?: unknown } | null)?.baseUrl;
  // A server that answers with an error of its own is there, only not well.
  const answered = error.code === "unavailable" && error.status !== undefined;
  if (typeof url === "string" && !answered && ["not-found", "invalid-response", "unavailable", "timeout"].includes(error.code)) {
    return new AppError("No media server answers at that address. Check the address and the port.", "err.mediaServerNotThere", 502);
  }
  if (error.code !== "invalid-input" || typeof url !== "string") return error;
  try { normalizeMediaServerUrl(url); return error; } catch {
    return new AppError("Enter the whole server address, including http:// or https://.", "err.mediaServerUrlInvalid", 400);
  }
};

const malformed = (message: string): MediaServerError => new MediaServerError("invalid-input", message);

const jsonOnly: express.RequestHandler = (req, _res, next) => {
  if (typeof req.is(["application/json", "application/*+json"]) !== "string") {
    return next(new AppError("This request must be JSON.", "err.invalidRequest", 415));
  }
  next();
};

const noStore: express.RequestHandler = (_req, res, next) => {
  res.setHeader("cache-control", "no-store");
  next();
};

/** The client went away before an answer could be written: nothing is sent and nothing is
 *  logged beyond the debug line, so a disconnect never becomes a 500. */
class ClientGone extends Error {}

/** The same cap the image transport already enforces. The route holds the body only so the
 *  browser gets a length; a larger body is refused before any byte is written. */
const ARTWORK_MAX_BYTES = 5 * 1024 * 1024;

/** Headers the browser is allowed to see. `x-image-from` stays on the internal response. */
const ARTWORK_RESPONSE_HEADERS = ["content-type", "cache-control", "etag", "x-content-type-options"] as const;

const writeArtworkHeaders = (res: express.Response, response: Response): void => {
  for (const name of ARTWORK_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) res.setHeader(name, value);
  }
};

const imageFrom = (response: Response): "memory" | "disk" | "upstream" => {
  const value = response.headers.get(IMAGE_FROM_HEADER);
  return value === "memory" || value === "disk" || value === "upstream" ? value : "upstream";
};

const assertNoBody = (req: express.Request): void => {
  if (req.body !== undefined || Number(req.header("content-length") ?? 0) > 0 || req.header("transfer-encoding")) {
    throw malformed("The media-server request must not carry a body.");
  }
};

const assertNoQuery = (query: unknown): void => {
  if (query === undefined || query === null) return;
  if (typeof query !== "object" || Array.isArray(query)) throw malformed("The media-server query is malformed.");
  if (Object.keys(query as object).length > 0) throw malformed("The media-server request has an unknown query field.");
};

const CARD_QUERY_KEYS = ["filter", "skip", "limit"];
const CARD_SKIP_MAX = 1000;
const CARD_LIMIT_MAX = 120;
const CARD_LIMIT_DEFAULT = 20;
const REMOVAL_QUERY_KEYS = ["forget"];

/** What one removal may carry: a body is refused, the only query key is `forget` and its only
 *  values are the two exact strings. Anything else -- an array, a nested object, another key --
 *  is refused before the manager is asked to change anything. */
const removalOptions = (req: express.Request): { forget?: boolean } | undefined => {
  assertNoBody(req);
  const query = req.query as Record<string, unknown>;
  for (const key of Object.keys(query)) {
    if (!REMOVAL_QUERY_KEYS.includes(key)) throw malformed("The media-server request has an unknown query field.");
  }
  const raw = query.forget;
  if (raw === undefined) return undefined;
  if (raw !== "true" && raw !== "false") throw malformed("The media-server forget flag is not supported.");
  return { forget: raw === "true" };
};

/** The personal card list takes three fixed query fields and nothing else: a required filter,
 *  a bounded skip and a bounded page. A body is refused like every other media-server read. */
const cardOptions = (req: express.Request): { filter: "resume" | "favorites"; skip: number; limit: number } => {
  assertNoBody(req);
  const query = req.query as Record<string, unknown>;
  for (const key of Object.keys(query)) {
    if (!CARD_QUERY_KEYS.includes(key)) throw malformed("The media-server request has an unknown query field.");
  }
  const filter = query.filter;
  if (filter !== "favorites" && filter !== "resume") throw malformed("The remote card filter is required.");
  const bounded = (raw: unknown, fallback: number, min: number, max: number): number => {
    if (raw === undefined || raw === "") return fallback;
    if (typeof raw !== "string" || !/^\d{1,4}$/.test(raw)) throw malformed("The remote card page is out of range.");
    const value = Number(raw);
    if (value < min || value > max) throw malformed("The remote card page is out of range.");
    return value;
  };
  return { filter, skip: bounded(query.skip, 0, 0, CARD_SKIP_MAX), limit: bounded(query.limit, CARD_LIMIT_DEFAULT, 1, CARD_LIMIT_MAX) };
};

/** The preview takes at most one opaque parent id and no body; every other key is refused
 *  before the manager re-proves the parent against the granted library. */
const previewParent = (req: express.Request): string | undefined => {
  assertNoBody(req);
  const query = req.query as Record<string, unknown>;
  for (const key of Object.keys(query)) {
    if (key !== "parentId" && key !== "artwork") throw malformed("The media-server request has an unknown query field.");
  }
  if (query.artwork !== undefined && query.artwork !== "children") throw malformed("The preview artwork mode is invalid.");
  const raw = query.parentId;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MEDIA_SERVER_LIMITS.upstreamId) {
    throw malformed("The media-server item id is missing or too long.");
  }
  return raw;
};

/** The streams route takes one optional `name` (a resolved catalogue or series title), bounded
 *  to 256 characters; every other query key is refused before the manager is asked to match. */
const streamName = (req: express.Request): string | undefined => {
  assertNoBody(req);
  const query = req.query as Record<string, unknown>;
  for (const key of Object.keys(query)) {
    if (key !== "name") throw malformed("The media-server request has an unknown query field.");
  }
  const raw = query.name;
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || raw.length > 256) throw malformed("The media-server search term is too long.");
  return raw;
};

export function registerMediaServerRoutes(app: express.Application, deps: MediaServersDeps): void {
  const { store, mediaServers, mosaics, mosaicComposer = composeMosaic, mediaSources, remotePersonal, playbackReports, ownerOf, currentUser, requireAccess } = deps;
  const remoteItems = new RemoteItemMatcher(deps.libraryCandidates, { timeoutMs: deps.remoteMatchTimeoutMs });

  /** The one request guard: the acting account, the captured library and connection, the abort
   *  wiring, and every re-check the response boundary repeats before a byte or a JSON value
   *  leaves. `after` runs between those checks and the send, for a route that carries its own
   *  projection proof. */
  const guardRequest = async <T>(
    req: express.Request,
    res: express.Response,
    member: boolean,
    fn: (req: express.Request, authority: MediaServerAuthority, signal: AbortSignal) => Promise<unknown>,
    after?: (authority: MediaServerAuthority, result: T) => void,
  ): Promise<T> => {
    const user = currentUser(req);
    if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
    const permissionStamp = user.permissionsVersion;
    const authority: MediaServerAuthority = {
      actor: { id: user.id, secret: user.secret },
      session: ownerOf(req).sid,
      assertCurrent: () => requireAccess(req),
    };
    const library = req.method === "GET" && member ? deps.store.remoteLibraries().find((entry) => entry.id === req.params.id) : undefined;
    const connection = library ? deps.store.mediaConnections().find((entry) => entry.id === library.connectionId) : undefined;
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    req.on("aborted", onClose);
    res.on("close", onClose);
    try {
      const result = (await fn(req, authority, controller.signal)) as T;
      authority.assertCurrent();
      const current = currentUser(req);
      if (!current || current.id !== authority.actor.id || current.secret !== authority.actor.secret || current.disabled || current.mustChangePassword) {
        throw new ResourceError(401, "AUTH_REQUIRED");
      }
      if (!member && current.role !== "admin") throw new ForbiddenError();
      if (current.permissionsVersion !== permissionStamp) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
      if (library) {
        const fresh = deps.store.remoteLibraries().find((entry) => entry.id === library.id);
        const upstream = fresh ? deps.store.mediaConnections().find((entry) => entry.id === fresh.connectionId) : undefined;
        if (!fresh?.enabled || !upstream?.enabled || (current.role !== "admin" && !fresh.allowedUsers.includes(current.id))) {
          throw new ResourceError(404, "RESOURCE_NOT_FOUND");
        }
        if (upstream.generation !== connection?.generation || upstream.secretRef !== connection?.secretRef) {
          throw new MediaServerError("stale-generation", "The media-server configuration changed.");
        }
      }
      if (controller.signal.aborted) throw new MediaServerError("cancelled", "The media-server request was cancelled.");
      after?.(authority, result);
      return result;
    } catch (error) {
      if (isMediaServerError(error) && (error.code === "cancelled" || error.code === "closed") && controller.signal.aborted) {
        log("DEBUG", "Media-server request ended with the client", { path: req.path });
        throw new ClientGone();
      }
      if (error instanceof AppError || error instanceof ResourceError) throw error;
      if (isMediaServerError(error)) throw toHttpError(error);
      throw error;
    } finally {
      req.off("aborted", onClose);
      res.off("close", onClose);
    }
  };

  const handle = (
    fn: (req: express.Request, authority: MediaServerAuthority, signal: AbortSignal) => Promise<unknown>,
    status = 200,
    member = false,
  ): express.RequestHandler => asyncRoute(async (req, res) => {
    let result: unknown;
    try {
      result = await guardRequest(req, res, member, fn);
    } catch (error) {
      if (error instanceof ClientGone) return;
      throw error;
    }
    if (status === 204) res.status(status).end();
    else res.status(status).json(result);
  });

  const body = (req: express.Request): unknown => req.body ?? {};

  app.get("/api/media-servers", handle(async (req, authority) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return mediaServers.listConnections(authority);
  }));
  app.get("/api/media-servers/libraries", handle(async (req, authority) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return { libraries: await mediaServers.listAdminLibraries(authority) };
  }));
  app.get("/api/media-servers/export", handle(async (req, authority) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return mediaServers.exportConfiguration(authority);
  }));
  app.post("/api/media-servers/import", handle(async (req, authority, signal) =>
    mediaServers.importConfiguration(authority, body(req), signal), 201));
  app.post("/api/media-servers/plex/pins", noStore, jsonOnly, handle(async (req, authority, signal) =>
    mediaServers.createPlexPin(authority, body(req), signal), 201));
  app.get("/api/media-servers/plex/pins/:handle", noStore, handle(async (req, authority, signal) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return mediaServers.pollPlexPin(authority, req.params.handle, signal);
  }));
  app.post("/api/media-servers", noStore, jsonOnly, handle(async (req, authority, signal) => {
    const input = body(req);
    const plex = typeof input === "object" && input !== null && !Array.isArray(input) && (input as { provider?: unknown }).provider === "plex";
    try {
      return await (plex
        ? mediaServers.createPlexConnection(authority, input, signal)
        : mediaServers.createConnection(authority, input, signal));
    } catch (error) { throw setupError(error, input); }
  }, 201));
  app.post("/api/media-servers/:id/reauthenticate", handle(async (req, authority, signal) => {
    const input = body(req);
    try { return await mediaServers.reauthenticate(authority, req.params.id, input, signal); }
    catch (error) { throw setupError(error, input); }
  }));
  app.get("/api/media-servers/:id/libraries", handle(async (req, authority, signal) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return { items: await mediaServers.discoverLibraries(authority, req.params.id, signal) };
  }));
  app.post("/api/media-servers/:id/libraries", handle(async (req, authority, signal) =>
    mediaServers.attachLibrary(authority, req.params.id, body(req), signal), 201));
  app.get("/api/media-servers/:id/changes", handle(async (req, authority, signal) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return mediaServers.connectionChanges(authority, req.params.id, signal);
  }));
  app.patch("/api/media-servers/:id", handle(async (req, authority, signal) =>
    mediaServers.patchConnection(authority, req.params.id, body(req), signal)));
  app.delete("/api/media-servers/:id", handle(async (req, authority, signal) =>
    mediaServers.removeConnection(authority, req.params.id, signal, removalOptions(req)), 204));
  app.patch("/api/remote-libraries/:id", handle(async (req, authority, signal) =>
    mediaServers.patchLibrary(authority, req.params.id, body(req), signal)));
  app.put("/api/remote-libraries/:id/folder-link", jsonOnly, handle(async (req, authority, signal) =>
    deps.moves.link(authority, req.params.id, body(req), signal)));
  app.delete("/api/remote-libraries/:id", handle(async (req, authority, signal) =>
    mediaServers.deleteLibrary(authority, req.params.id, signal, removalOptions(req)), 204));
  app.get("/api/remote-libraries", handle(async (req, authority, signal) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return { libraries: await mediaServers.visibleLibraries(authority, signal) };
  }, 200, true));
  // Registered before the `:id` routes so the two-segment personal path is never read as a
  // library handle, and its projections are covered by the guard that reads every captured
  // library, not only one.
  app.get("/api/remote-libraries/personal", asyncRoute(async (req, res) => {
    const options = cardOptions(req);
    let result: RemoteCards;
    try {
      result = await guardRequest(
        req, res, true,
        (_request, authority, signal) => remotePersonal.cards(authority, options, signal),
        (authority, value) => remotePersonal.assertCardsCurrent(authority, value),
      );
    } catch (error) {
      if (error instanceof ClientGone) return;
      throw error;
    }
    res.status(200).json(result);
  }));
  app.get("/api/remote-libraries/:id/browse", handle(async (req, authority, signal) => {
    assertNoBody(req);
    return mediaServers.browseDirectory(authority, req.params.id, req.query, signal);
  }, 200, true));
  app.get("/api/remote-libraries/:id/preview", handle(async (req, authority, signal) => {
    const parentId = previewParent(req);
    const { posters, versions } = await mediaServers.previewDirectory(authority, req.params.id, parentId, signal, req.query.artwork === "children");
    // More than one picture is one fan, composed on demand behind an address that is stable
    // until one of those pictures changes: the tile asks for it with its own shape.
    if (posters.length < 2) return { posters };
    const parent = parentId === undefined ? "" : `&parent=${encodeURIComponent(parentId)}`;
    return { posters, mosaic: `/api/remote-libraries/${encodeURIComponent(String(req.params.id))}/mosaic?c=2&v=${encodeURIComponent(MosaicCache.stamp(versions))}${parent}` };
  }, 200, true));
  /** One folder's fan, composed here from the pictures the tile would have drawn itself. The
   *  address carries the stamp of those pictures and the shape the tile draws, so a changed fan
   *  is a new address; the bytes are kept under both. */
  app.get("/api/remote-libraries/:id/mosaic", asyncRoute(async (req, res) => {
    const requested = req.query as Record<string, unknown>;
    for (const key of Object.keys(requested)) {
      if (key !== "c" && key !== "parent" && key !== "shape" && key !== "v") throw malformed("The mosaic request has an unknown query field.");
    }
    if (requested.c !== undefined && requested.c !== "2") throw malformed("The mosaic cache generation is not supported.");
    const shape = mosaicShape(requested.shape);
    const result = await guardRequest<{ sources: Buffer[]; versions: string[]; composed: Buffer }>(req, res, true, async (request, authority, signal) => {
      assertNoBody(request);
      const { sources, versions } = await mediaServers.mosaicSources(authority, request.params.id, requested.parent, signal);
      if (sources.length < 2) return { sources, versions, composed: Buffer.alloc(0) };
      const stamp = MosaicCache.stamp(versions);
      const key = `${String(request.params.id)}\u0000${String(requested.parent ?? "")}\u0000${shape}\u0000${stamp}`;
      const composed = await mosaics.compose(key, () => mosaicComposer(sources, shape, signal));
      return { sources, versions, composed };
    });
    const { sources, versions, composed } = result;
    if (sources.length < 2) return void res.status(404).end();
    const stamp = MosaicCache.stamp(versions);
    const etag = `"${stamp}"`;
    if (req.headers["if-none-match"] === etag) {
      res.setHeader("etag", etag);
      res.setHeader("cache-control", REMOTE_IMAGE_CACHE_CONTROL);
      return void res.status(304).end();
    }
    res.setHeader("content-type", "image/jpeg");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("cache-control", REMOTE_IMAGE_CACHE_CONTROL);
    res.setHeader("etag", etag);
    res.send(composed);
  }));
  app.get("/api/remote-libraries/:id/items/:itemId/episodes", handle(async (req, authority, signal) => {
    assertNoBody(req);
    return mediaServers.itemEpisodes(authority, req.params.id, req.params.itemId, req.query, signal);
  }, 200, true));
  /** Where the caller is, on the listings whose rows the client ranks: an order chosen for away
   *  from home applies from the answer that brings the rows. */
  const markNetwork: express.RequestHandler = (req, res, next) => {
    res.setHeader("x-network", requestIsAway(req, store) ? "away" : "home");
    next();
  };
  app.get("/api/remote-libraries/:id/items/:itemId/sources", markNetwork, handle(async (req, authority, signal) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return { streams: await mediaSources.list(authority, ownerOf(req), String(req.params.id), String(req.params.itemId), signal) };
  }, 200, true));
  app.get("/api/remote-libraries/:id/streams/:type/:catalogId", markNetwork, handle(async (req, authority, signal) => {
    const name = streamName(req);
    return { streams: await mediaSources.matched(authority, ownerOf(req), String(req.params.id), String(req.params.type), String(req.params.catalogId), signal, name) };
  }, 200, true));
  // Fixed Primary|Backdrop only and at most the optional `tag`, `size` and `surface` queries.
  // The body is collected and sent with Content-Length: Mobile Safari does not store a chunked
  // poster, so a repeat visit would fetch it again. The grant is still re-checked on every
  // chunk before anything is written. A failure or a disconnect sends no body. The browser
  // revalidates a successful response, and an If-None-Match is a local 304 once the manager's
  // checks still hold.
  const artworkRoute = (targetKind: "library" | "item") => asyncRoute(async (req, res) => {
    let response: Response;
    try {
      response = await guardRequest(req, res, true, (request, authority, signal) => {
        assertNoBody(request);
        const query = request.query as Record<string, unknown>;
        for (const key of Object.keys(query)) {
          if (key !== "c" && key !== "tag" && key !== "size" && key !== "surface") throw malformed("The media-server request has an unknown query field.");
        }
        if (query.c !== undefined && query.c !== "2") throw malformed("The image cache generation is not supported.");
        const tag = query.tag;
        const size = query.size;
        const surface = query.surface;
        if (surface !== undefined && surface !== "catalog" && surface !== "library" && surface !== "remote" && surface !== "home") {
          throw malformed("The image surface is not supported.");
        }
        const ifNoneMatch = request.header("if-none-match");
        const artworkOptions = {
          ...(tag === undefined ? {} : { tag }),
          ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
          ...(size === undefined ? {} : { size }),
          ...(surface === undefined ? {} : { surface }),
        };
        return targetKind === "library"
          ? mediaServers.readLibraryArtwork(authority, request.params.id, String(request.params.imageType), signal, artworkOptions)
          : mediaServers.readArtwork(authority, request.params.id, request.params.itemId, String(request.params.imageType), signal, artworkOptions);
      });
    } catch (error) {
      if (error instanceof ClientGone) return;
      throw error;
    }
    const surface = imageSurface(req.query.surface, "remote");
    const asked = askedSurface(req.query.surface);
    const cache = response.headers.get("cache-control");
    if (response.status === 304 || !response.body) {
      res.status(response.status);
      writeArtworkHeaders(res, response);
      res.end();
      logPoster({ kind: "remote", surface, asked, status: response.status, bytes: 0, cache });
      return;
    }
    const reader = response.body.getReader();
    let clientLeft = false;
    const onClose = () => {
      // A finished response also emits close. Only a request the client already dropped
      // cancels the read, and it cancels before any byte has been written.
      if (!req.destroyed) return;
      clientLeft = true;
      void reader.cancel().catch(() => undefined);
    };
    res.on("close", onClose);
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        if (clientLeft || req.destroyed) throw new ClientGone();
        const chunk = await reader.read();
        if (chunk.done) break;
        const piece = Buffer.from(chunk.value);
        if (total + piece.length > ARTWORK_MAX_BYTES) {
          void reader.cancel().catch(() => undefined);
          throw new MediaServerError("response-too-large", "The media server image is too large.");
        }
        chunks.push(piece);
        total += piece.length;
      }
    } catch (error) {
      res.off("close", onClose);
      if (clientLeft || error instanceof ClientGone || req.destroyed) {
        log("DEBUG", "Media-server image stream ended early", { path: req.path, reason: "client" });
        return;
      }
      log("INFO", "Poster was not sent", {
        kind: "remote", surface, asked, reason: isMediaServerError(error) ? error.code : "failed",
      });
      if (isMediaServerError(error)) throw toHttpError(error);
      throw error;
    }
    res.off("close", onClose);
    if (clientLeft || req.destroyed || res.writableEnded || res.destroyed) {
      log("DEBUG", "Media-server image stream ended early", { path: req.path, reason: "client" });
      return;
    }
    const bytes = Buffer.concat(chunks, total);
    res.status(response.status);
    writeArtworkHeaders(res, response);
    res.setHeader("content-length", String(bytes.length));
    res.end(bytes);
    logPoster({ kind: "remote", surface, asked, from: imageFrom(response), status: response.status, bytes: bytes.length, cache });
  });
  app.get("/api/remote-libraries/:id/artwork/:imageType", artworkRoute("library"));
  app.get("/api/remote-libraries/:id/items/:itemId/artwork/:imageType", artworkRoute("item"));
  app.get("/api/remote-libraries/:id/items/:itemId/state", handle(async (req, authority, signal) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    return remotePersonal.read(authority, req.params.id, req.params.itemId, signal);
  }, 200, true));
  app.patch("/api/remote-libraries/:id/items/:itemId/state", handle(async (req, authority, signal) => {
    const patch = body(req) as Record<string, unknown> | undefined;
    const recorder = deps.partyRecorder?.(req);
    if (recorder?.record === false && patch) {
      // Only the position is another device's to write; a favourite is still a favourite.
      for (const key of ["position", "duration", "mediaSourceId", "final"]) delete patch[key];
      if (!Object.keys(patch).length) return remotePersonal.read(authority, req.params.id, req.params.itemId, signal);
    }
    if (recorder?.final === false && patch) delete patch.final;
    return remotePersonal.patch(authority, req.params.id, req.params.itemId, patch, signal);
  }, 200, true));
  app.post("/api/remote-libraries/:id/items/:itemId/deletion", noStore, handle(async (req, authority, signal) => {
    assertNoQuery(req.query);
    return deps.deletions.preview(authority, req.params.id, req.params.itemId, signal);
  }, 200, true));
  app.post("/api/remote-libraries/:id/items/:itemId/delete", noStore, jsonOnly, handle(async (req, authority, signal) => {
    assertNoQuery(req.query);
    return deps.deletions.remove(authority, req.params.id, req.params.itemId, body(req), signal);
  }, 200, true));
  app.post("/api/remote-libraries/:id/items/:itemId/matches", noStore, jsonOnly, handle(async (req, authority, signal) => {
    assertNoQuery(req.query);
    return deps.matching.search(authority, req.params.id, req.params.itemId, body(req), signal);
  }, 200, true));
  app.post("/api/remote-libraries/:id/items/:itemId/match", noStore, jsonOnly, handle(async (req, authority, signal) => {
    assertNoQuery(req.query);
    return deps.matching.apply(authority, req.params.id, req.params.itemId, body(req), signal);
  }, 200, true));
  app.post("/api/remote-libraries/:id/items/:itemId/refresh", noStore, handle(async (req, authority, signal) => {
    assertNoQuery(req.query);
    return deps.matching.refresh(authority, req.params.id, req.params.itemId, signal);
  }, 202, true));
  app.post("/api/remote-libraries/:id/items/:itemId/placement", noStore, handle(async (req, authority, signal) => {
    assertNoQuery(req.query);
    return deps.moves.preview(authority, req.params.id, req.params.itemId, signal);
  }, 200, true));
  app.post("/api/remote-libraries/:id/items/:itemId/move", noStore, jsonOnly, handle(async (req, authority, signal) => {
    assertNoQuery(req.query);
    return deps.moves.move(authority, req.params.id, req.params.itemId, body(req), signal);
  }, 202, true));
  app.post("/api/remote-libraries/:id/items/:itemId/rename", noStore, jsonOnly, handle(async (req, authority, signal) => {
    assertNoQuery(req.query);
    return deps.moves.rename(authority, req.params.id, req.params.itemId, body(req), signal);
  }, 202, true));
  app.post("/api/remote-libraries/:id/items/:itemId/playing", handle(async (req, authority) => {
    assertNoQuery(req.query);
    const report = readPlaybackReport(body(req));
    // A stop always passes: it ends what this very device told the media server about.
    if (report.event !== "stop" && deps.partyRecorder?.(req).record === false) return;
    await playbackReports.report(authority, String(req.params.id), String(req.params.itemId), report);
  }, 204, true));
  app.get("/api/remote-libraries/:id/items/:itemId", handle(async (req, authority, signal) => {
    assertNoBody(req);
    assertNoQuery(req.query);
    const detail = await mediaServers.itemDetail(authority, req.params.id, req.params.itemId, signal);
    return {
      item: await remoteItems.enrich(String(req.params.id), detail.item, deps.language()),
      capabilities: detail.capabilities,
    };
  }, 200, true));
  app.get("/api/remote-libraries/:id/items", handle(async (req, authority, signal) => {
    assertNoBody(req);
    return mediaServers.browseItems(authority, req.params.id, req.query, signal);
  }, 200, true));
}
