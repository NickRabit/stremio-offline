import type express from "express";
import type { FetchLike } from "../debrid.js";
import { composeFilmSeries, filmSeries, type FilmSeriesResponse } from "../film-series.js";
import type { FilmSeriesMembers } from "../film-series-members.js";
import { normalizeLanguage } from "../language.js";
import type { Viewer } from "../libraries.js";
import type { MediaServerAuthority } from "../media-server-manager.js";
import { isMediaServerError, type MediaServerErrorCode, type PublicRemoteLibrary } from "../media-server-types.js";
import type { Store, UserPrefs } from "../store.js";
import { tmdbIdOf } from "../tmdb.js";
import type { UserData, UserRecord } from "../users.js";
import { asyncRoute, routeDisconnectSignal, viewerOf } from "./context.js";

export interface FilmSeriesRouteDeps {
  store: Store;
  currentUser(req: express.Request): UserRecord | undefined;
  requireAccess(req: express.Request): void;
  prefsOf(req: express.Request): UserPrefs;
  dataOf(req: express.Request): UserData;
  ownedTitles(viewer: Viewer): ReadonlySet<string>;
  authorityOf(req: express.Request): MediaServerAuthority;
  remote: {
    visibleLibraries(authority: MediaServerAuthority, signal?: AbortSignal): Promise<PublicRemoteLibrary[]>;
    matchingItems(authority: MediaServerAuthority, libraryId: string, type: "movie", catalogId: string, signal?: AbortSignal): Promise<unknown[]>;
  };
  imageProxy: { rewriteFilmSeries(response: FilmSeriesResponse): FilmSeriesResponse };
  fetchImpl?: FetchLike;
  now?: () => number;
  members?: FilmSeriesMembers;
}

const REMOTE_TTL_MS = 10 * 60_000;
const REMOTE_CACHE_LIMIT = 500;
const REMOTE_CONCURRENCY = 2;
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

const recordHasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

export function registerFilmSeriesRoutes(app: express.Application, deps: FilmSeriesRouteDeps): void {
  const remoteCache = new Map<string, RemoteCacheEntry>();
  // viewer + library -> when it failed. Without it every opening of every film detail asked a
  // server that is down once per part, each waiting for the connection to fail.
  const remoteDown = new Map<string, number>();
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

  app.get("/api/meta/:type/:id/film-series", asyncRoute(async (req, res) => {
    const type = String(req.params.type);
    if (type !== "movie") {
      res.json({ series: null } satisfies FilmSeriesResponse);
      return;
    }
    const language = normalizeLanguage(String(req.query.language ?? "")) ?? deps.prefsOf(req).uiLanguage;
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const apiKey = deps.store.settings().tmdbApiKey;
      if (!apiKey) {
        res.json({ series: null } satisfies FilmSeriesResponse);
        return;
      }
      const id = String(req.params.id);
      const tmdbId = await tmdbIdOf("movie", id, { apiKey, language }, deps.fetchImpl, disconnect.signal);
      if (disconnect.signal.aborted) return;
      if (tmdbId === null) {
        res.json({ series: null } satisfies FilmSeriesResponse);
        return;
      }
      const lookup = await filmSeries(tmdbId, language, {
        tmdb: { apiKey, language },
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.members ? { members: deps.members } : {}),
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted) return;
      deps.requireAccess(req);
      if (lookup.status !== "found") {
        res.json({ series: null } satisfies FilmSeriesResponse);
        return;
      }

      const user = deps.currentUser(req);
      const viewer = viewerOf(user);
      const data = deps.dataOf(req);
      const authority = deps.authorityOf(req);
      const now = nowOf();
      const remoteAvailable = new Map<number, Array<"jellyfin" | "emby">>();
      const unknown = new Set<number>();
      let libraries: PublicRemoteLibrary[] = [];
      try {
        libraries = (await deps.remote.visibleLibraries(authority, disconnect.signal))
          .filter((library) => library.enabled && (library.type === "movie" || library.type === "mixed") && library.provider);
      } catch (error) {
        if (disconnect.signal.aborted) return;
        for (const part of lookup.series.parts) unknown.add(part.tmdbId);
      }
      if (disconnect.signal.aborted) return;

      // Every part has a TMDB id; the IMDb id is missing when its lookup failed. A remote item may
      // carry only one of the two, so a part is asked by IMDb first and by TMDB when that finds
      // nothing -- a missing IMDb id must not read as "not available".
      const jobs = lookup.series.parts.flatMap((part) =>
        libraries.map((library) => ({ part, library, provider: library.provider! })));
      const downKey = (libraryId: string) => `${viewer.id}\0${libraryId}`;
      const isDown = (libraryId: string) => {
        const at = remoteDown.get(downKey(libraryId));
        if (at === undefined) return false;
        if (now - at < REMOTE_FAILURE_TTL_MS) return true;
        remoteDown.delete(downKey(libraryId));
        return false;
      };
      const isAvailable = async (libraryId: string, target: string): Promise<boolean> => {
        const cacheKey = `${viewer.id}\0${libraryId}\0${target}`;
        const hit = cachedRemote(cacheKey, now);
        if (hit !== undefined) return hit;
        const items = await deps.remote.matchingItems(authority, libraryId, "movie", target, disconnect.signal);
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
                available = await isAvailable(job.library.id, target);
              } catch (error) {
                if (disconnect.signal.aborted) return;
                failed = true;
                if (isServiceFailure(error)) {
                  serviceDown = true;
                  break;
                }
                continue;
              }
              if (disconnect.signal.aborted) return;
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
      if (disconnect.signal.aborted) return;

      const remoteWatched = new Set<string>();
      for (const value of Object.values(data.remoteMedia ?? {})) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const record = value as { title?: unknown; watched?: unknown };
        if (record.watched !== true || !record.title || typeof record.title !== "object" || Array.isArray(record.title)) continue;
        const title = record.title as { type?: unknown; id?: unknown };
        if (title.type === "movie" && typeof title.id === "string" && /^tt\d+$/.test(title.id)) remoteWatched.add(title.id);
      }
      const watchedTitles = data.watchedTitles ?? {};
      const watched = (imdb: string) =>
        recordHasOwn(watchedTitles, `movie:${imdb}`) || remoteWatched.has(imdb);

      const response: FilmSeriesResponse = {
        series: composeFilmSeries(lookup.series, {
          currentTmdbId: tmdbId,
          now,
          owned: deps.ownedTitles(viewer),
          remoteAvailable,
          availabilityUnknown: unknown,
          watched,
        }),
      };
      deps.requireAccess(req);
      res.json(deps.imageProxy.rewriteFilmSeries(response));
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
}
