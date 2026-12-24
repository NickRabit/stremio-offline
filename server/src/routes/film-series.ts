import type express from "express";
import { watchedFilmIds } from "../watched-films.js";
import type { FetchLike } from "../debrid.js";
import type { DownloadQueue, PendingAdmissionOutcome, PendingAdmissionRequest } from "../downloads.js";
import { AppError } from "../errors.js";
import { composeFilmSeries, filmSeries, mapLimit, type FilmSeries, type FilmSeriesPart, type FilmSeriesResponse } from "../film-series.js";
import type { FilmSeriesMembers } from "../film-series-members.js";
import { normalizeLanguage } from "../language.js";
import type { Viewer } from "../libraries.js";
import { log } from "../logger.js";
import type { MediaServerAuthority } from "../media-server-manager.js";
import { isMediaServerError, isMediaServerKind, type MediaServerErrorCode, type MediaServerKind, type PublicRemoteLibrary } from "../media-server-types.js";
import { titleLanguage } from "../ranking.js";
import { tmdbIdOf } from "../tmdb.js";
import type { UserData } from "../users.js";
import { asyncRoute, routeDisconnectSignal, viewerOf } from "./context.js";
import { createSelectionParser, mayQueueGuard, type SelectionDeps } from "./downloads.js";
import { admitsRemoteProviders, invalidSourceProfileReference, legacySelectionFromAdmission, materializeSourceProfileAdmission, profileSelectionReference } from "./source-profile-selection.js";

export interface FilmSeriesRouteDeps extends SelectionDeps {
  queue: Pick<DownloadQueue, "activeFilms" | "admitPendingBatch">;
  posterOf(value: unknown): string | undefined;
  requireAccess(req: express.Request): void;
  dataOf(req: express.Request): UserData;
  ownedTitles(viewer: Viewer): ReadonlySet<string>;
  authorityOf(req: express.Request): MediaServerAuthority;
  remote: {
    visibleLibraries(authority: MediaServerAuthority, signal?: AbortSignal): Promise<PublicRemoteLibrary[]>;
    matchingItems(authority: MediaServerAuthority, libraryId: string, type: "movie", catalogId: string, signal?: AbortSignal, nameHint?: string): Promise<unknown[]>;
    /** Undefined when `matchingItems` alone proves that a film is not there. */
    movieIds(authority: MediaServerAuthority, libraryId: string, signal?: AbortSignal): Promise<ReadonlySet<string> | undefined>;
    hasUnaskableFilms(authority: MediaServerAuthority): boolean;
  };
  imageProxy: { rewriteFilmSeries(response: FilmSeriesResponse): FilmSeriesResponse };
  fetchImpl?: FetchLike;
  now?: () => number;
  members?: FilmSeriesMembers;
}

const REMOTE_TTL_MS = 10 * 60_000;
const REMOTE_CACHE_LIMIT = 500;
const REMOTE_CONCURRENCY = 2;
/** Libraries whose film ids are kept at once, per viewer. */
const REMOTE_IDS_LIMIT = 32;
/** A media server that just failed is not asked again for this long, by any opening. */
const REMOTE_FAILURE_TTL_MS = 60_000;
/** Failures of the server itself (connection, sign-in, overload). Only these pause the library
 *  for a minute; anything else -- an item deleted between the search and its detail, one odd
 *  row -- belongs to that one part, and the next part is still asked. */
const SERVICE_FAILURES: ReadonlySet<MediaServerErrorCode> = new Set<MediaServerErrorCode>([
  "timeout",
  "busy",
  "closed",
  "authentication-required",
  "forbidden",
  "rate-limited",
  "unavailable",
  "unsafe-address",
  "secret-key-unavailable",
  "secret-unavailable",
]);
const isServiceFailure = (error: unknown) => !isMediaServerError(error) || SERVICE_FAILURES.has(error.code);

interface RemoteCacheEntry {
  at: number;
  available: boolean;
}

/** No film series is anywhere near this long; the list only has to be bounded. */
const PARTS_MAX = 200;
const META_CONCURRENCY = 4;

interface FilmSeriesDownloadResult {
  tmdbId: number;
  outcome: PendingAdmissionOutcome["outcome"] | "unknown" | "unreleased" | "unidentified" | "invalid";
}

const refusalOf = (part: FilmSeriesPart | undefined): FilmSeriesDownloadResult["outcome"] =>
  !part ? "invalid"
    : part.download ? "alreadyQueued"
      : part.available.length ? "presentLocally"
      : !part.released ? "unreleased"
        : part.availabilityUnknown ? "unknown"
          : !part.id ? "unidentified"
            // Only a film that reached the queue meanwhile is left.
            : "alreadyQueued";

export function registerFilmSeriesRoutes(app: express.Application, deps: FilmSeriesRouteDeps): void {
  const remoteCache = new Map<string, RemoteCacheEntry>();
  // viewer + library -> when it failed. Without it every opening of every film detail asked a
  // server that is down once per part, each waiting for the connection to fail.
  const remoteDown = new Map<string, number>();
  const idsCache = new Map<string, { at: number; ids: ReadonlySet<string> }>();
  const nowOf = () => deps.now?.() ?? Date.now();

  const cachedRemote = (key: string, now: number): boolean | undefined => {
    const entry = remoteCache.get(key);
    if (!entry) return undefined;
    if (now - entry.at < REMOTE_TTL_MS) {
      remoteCache.delete(key);
      remoteCache.set(key, entry);
      return entry.available;
    }
    remoteCache.delete(key);
    return undefined;
  };

  const rememberRemote = (key: string, available: boolean, now: number) => {
    remoteCache.delete(key);
    remoteCache.set(key, { at: now, available });
    if (remoteCache.size <= REMOTE_CACHE_LIMIT) return;
    const oldest = remoteCache.keys().next().value;
    if (oldest !== undefined) remoteCache.delete(oldest);
  };

  /** The series of one film as this account sees it. Null when there is none to show, undefined
   *  once the caller has gone away. For the parts in `fresh` a remembered "not there" does not
   *  count: the media servers are asked again. */
  const viewerSeries = async (req: express.Request, id: string, language: string, signal: AbortSignal, fresh: ReadonlySet<unknown> = new Set()): Promise<FilmSeries | null | undefined> => {
    const apiKey = deps.store.settings().tmdbApiKey;
    if (!apiKey) return null;
    const tmdbId = await tmdbIdOf("movie", id, { apiKey, language }, deps.fetchImpl, signal);
    if (signal.aborted) return undefined;
    if (tmdbId === null) return null;
    const lookup = await filmSeries(tmdbId, language, {
      tmdb: { apiKey, language },
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.members ? { members: deps.members } : {}),
      signal,
    });
    if (signal.aborted) return undefined;
    deps.requireAccess(req);
    if (lookup.status !== "found") return null;

    const user = deps.currentUser(req);
    const viewer = viewerOf(user);
    const data = deps.dataOf(req);
    const authority = deps.authorityOf(req);
    const now = nowOf();
    const remoteAvailable = new Map<number, Array<MediaServerKind>>();
    const unknown = new Set<number>();
    let libraries: Array<PublicRemoteLibrary & { provider: MediaServerKind }> = [];
    try {
      libraries = (await deps.remote.visibleLibraries(authority, signal))
        .filter((library): library is PublicRemoteLibrary & { provider: MediaServerKind } =>
          library.enabled && (library.type === "movie" || library.type === "mixed") && isMediaServerKind(library.provider));
      // A library that cannot be asked may well hold the film.
      if (deps.remote.hasUnaskableFilms(authority)) for (const part of lookup.series.parts) unknown.add(part.tmdbId);
    } catch (error) {
      if (signal.aborted) return undefined;
      for (const part of lookup.series.parts) unknown.add(part.tmdbId);
    }
    if (signal.aborted) return undefined;

    // Every part has a TMDB id; the IMDb id is missing when its lookup failed. A remote item may
    // carry only one of the two, so a part is asked by IMDb first and by TMDB when that finds
    // nothing -- a missing IMDb id must not read as "not available".
    const jobs = lookup.series.parts.flatMap((part) =>
      libraries.map((library) => ({ part, library, provider: library.provider })));
    const downKey = (libraryId: string) => `${viewer.id}\0${libraryId}`;
    const isDown = (libraryId: string) => {
      const at = remoteDown.get(downKey(libraryId));
      if (at === undefined) return false;
      if (now - at < REMOTE_FAILURE_TTL_MS) return true;
      remoteDown.delete(downKey(libraryId));
      return false;
    };
    const idReads = new Map<string, Promise<ReadonlySet<string> | undefined>>();
    const idsOf = (libraryId: string) => {
      let read = idReads.get(libraryId);
      if (!read) {
        const cacheKey = downKey(libraryId);
        const cached = idsCache.get(cacheKey);
        read = !fresh.size && cached && now - cached.at < REMOTE_TTL_MS
          ? Promise.resolve(cached.ids)
          : deps.remote.movieIds(authority, libraryId, signal).then((ids) => {
            idsCache.delete(cacheKey);
            if (ids) idsCache.set(cacheKey, { at: now, ids });
            if (idsCache.size > REMOTE_IDS_LIMIT) idsCache.delete(idsCache.keys().next().value!);
            return ids;
          });
        idReads.set(libraryId, read);
      }
      return read;
    };
    const isAvailable = async ({ library: { id: libraryId, provider }, part }: (typeof jobs)[number], target: string): Promise<boolean> => {
      const again = fresh.has(part.tmdbId);
      const cacheKey = `${viewer.id}\0${libraryId}\0${target}`;
      const hit = cachedRemote(cacheKey, now);
      if (hit === true || (hit === false && !again)) return hit;
      const ids = await idsOf(libraryId);
      if (ids) {
        const found = ids.has(target.startsWith("tmdb:") ? target : `imdb:${target}`);
        rememberRemote(cacheKey, found, now);
        return found;
      }
      let items = await deps.remote.matchingItems(authority, libraryId, "movie", target, signal);
      // Plex may have answered from ids it read minutes ago; a name makes it ask the server.
      if (again && !items.length && provider === "plex" && part.name) {
        items = await deps.remote.matchingItems(authority, libraryId, "movie", target, signal, part.name.slice(0, 200));
      }
      const available = items.length > 0;
      rememberRemote(cacheKey, available, now);
      return available;
    };
    let next = 0;
    const worker = async () => {
      for (;;) {
        const job = jobs[next++];
        if (!job) return;
        const targets = [...(job.part.id ? [job.part.id] : []), `tmdb:${job.part.tmdbId}`];
        let available = false;
        // A library that failed (in this request or within the last minute) is not asked
        // again: the part is marked unknown at once, unless a cached answer already exists.
        if (isDown(job.library.id)) {
          const cached = targets.some((target) => cachedRemote(`${viewer.id}\0${job.library.id}\0${target}`, now) === true);
          if (!cached) {
            unknown.add(job.part.tmdbId);
            continue;
          }
          available = true;
        } else {
          let failed = false;
          let serviceDown = false;
          for (const target of targets) {
            try {
              available = await isAvailable(job, target);
            } catch (error) {
              if (signal.aborted) return;
              failed = true;
              if (isServiceFailure(error)) {
                serviceDown = true;
                break;
              }
              continue;
            }
            if (signal.aborted) return;
            if (available) break;
          }
          if (serviceDown) {
            remoteDown.set(downKey(job.library.id), now);
            if (remoteDown.size > REMOTE_CACHE_LIMIT) remoteDown.delete(remoteDown.keys().next().value!);
          }
          if (!available && failed) {
            unknown.add(job.part.tmdbId);
            continue;
          }
        }
        if (!available) continue;
        const providers = remoteAvailable.get(job.part.tmdbId) ?? [];
        if (!providers.includes(job.provider)) providers.push(job.provider);
        remoteAvailable.set(job.part.tmdbId, providers);
      }
    };
    await Promise.all(Array.from({ length: Math.min(REMOTE_CONCURRENCY, jobs.length) }, worker));
    if (signal.aborted) return undefined;

    const watchedFilms = watchedFilmIds(data);
    const watched = (imdb: string) => watchedFilms.has(imdb);

    return composeFilmSeries(lookup.series, {
      currentTmdbId: tmdbId,
      now,
      owned: deps.ownedTitles(viewer),
      remoteAvailable,
      availabilityUnknown: unknown,
      watched,
      downloads: deps.queue.activeFilms(user?.id),
    });
  };

  app.get("/api/meta/:type/:id/film-series", asyncRoute(async (req, res) => {
    if (String(req.params.type) !== "movie") {
      res.json({ series: null } satisfies FilmSeriesResponse);
      return;
    }
    const language = normalizeLanguage(String(req.query.language ?? "")) ?? deps.prefsOf(req).uiLanguage;
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const series = await viewerSeries(req, String(req.params.id), language, disconnect.signal);
      if (series === undefined) return;
      deps.requireAccess(req);
      res.json(deps.imageProxy.rewriteFilmSeries({ series }));
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));

  /** Queues the confirmed parts through the ordinary rules path. The client only names them:
   *  what is missing is worked out again here, so a stale or made-up list queues nothing that
   *  is available, unknown, unreleased or already on its way. */
  app.post("/api/downloads/film-series", asyncRoute(async (req, res) => {
    const assertMayQueue = mayQueueGuard(deps);
    assertMayQueue(req);
    const owner = deps.currentUser(req);
    const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
    const id = typeof body.id === "string" ? body.id.trim() : "";
    const wanted = Array.isArray(body.parts) ? [...new Set(body.parts as unknown[])] : [];
    if (!id || !wanted.length || wanted.length > PARTS_MAX
      || !wanted.every((part): part is number => typeof part === "number" && Number.isSafeInteger(part) && part > 0)) {
      throw new AppError("The request was not understood.", "err.invalidRequest", 400);
    }
    const reference = profileSelectionReference(body.selection);
    if (!reference.present) throw invalidSourceProfileReference();
    const admit = () => materializeSourceProfileAdmission(deps, owner, reference.reference, "movie");
    const checked = admit();
    const selection = await createSelectionParser(deps)(req, {
      selection: legacySelectionFromAdmission(checked),
      remoteProviders: admitsRemoteProviders(checked),
      target: body.target,
      metaType: "movie",
      kind: "movie",
    });
    const language = deps.prefsOf(req).uiLanguage;
    const disconnect = routeDisconnectSignal(req, res);
    try {
      const series = await viewerSeries(req, id, language, disconnect.signal, new Set(wanted));
      if (series === undefined) return;
      if (series === null) throw new AppError("The film series could not be loaded. Try again later.", "err.filmSeriesUnavailable", 503);
      const parts = new Map(series.parts.map((part) => [part.tmdbId, part]));
      const viewer = viewerOf(owner);
      // The same name, year and artwork the film's own detail would queue it with.
      const films = await mapLimit(wanted.flatMap((tmdbId) => parts.get(tmdbId)?.downloadable ? [parts.get(tmdbId)!] : []), META_CONCURRENCY,
        async (part) => ({ part, meta: await deps.cachedMeta("movie", part.id!, language, viewer).catch(() => null) }));
      if (disconnect.signal.aborted) return;

      // The lookups took a while; the rights, the rules and the queue are read as they stand now.
      deps.requireAccess(req);
      const admission = admit();
      const libraryId = selection.targetSettings.libraryId ?? deps.defaultDownloadLibrary("movie")?.id;
      assertMayQueue(req, { libraryId });
      const active = deps.queue.activeFilms(owner?.id);
      const requests = films.flatMap(({ part, meta }): PendingAdmissionRequest[] => {
        if (active.has(part.id!) || active.has(`tmdb:${part.tmdbId}`)) return [];
        const title = meta?.name || part.name;
        const year = Number(String(meta?.releaseInfo ?? meta?.year ?? part.year ?? "").slice(0, 4)) || Number(part.year);
        const poster = deps.posterOf(meta?.poster ?? part.poster);
        const background = deps.posterOf(meta?.background);
        return [{
          title,
          source: {
            type: "movie",
            videoId: part.id!,
            selection: { ...legacySelectionFromAdmission(admission), titleLanguage: titleLanguage(meta?.language), targetSettings: selection.targetSettings },
          },
          media: {
            kind: "movie", title, id: part.id!, metaType: "movie",
            ...(poster ? { poster } : {}),
            ...(background ? { background } : {}),
            ...(year ? { year } : {}),
          },
          sourceAdmissionInput: admission,
        }];
      });
      const admitted = requests.length ? await deps.queue.admitPendingBatch(requests, owner?.id) : [];
      const outcomes = new Map(requests.map((request, index) => [request.source.videoId, admitted[index]!.outcome]));
      const results = wanted.map((tmdbId): FilmSeriesDownloadResult => {
        const part = parts.get(tmdbId);
        const outcome = part?.id ? outcomes.get(part.id) : undefined;
        return { tmdbId, outcome: outcome ?? refusalOf(part) };
      });
      const added = results.filter((result) => result.outcome === "queued").length;
      log("INFO", "Film series addition to the queue", { title: series.name, added, skipped: results.length - added });
      res.status(201).json({ added, skipped: results.length - added, results });
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
}
