import type { FetchLike } from "./debrid.js";
import type { FilmSeriesMembers } from "./film-series-members.js";
import { OutboundError } from "./outbound.js";
import { keyFingerprint } from "./title-extras.js";
import type { MediaServerKind } from "./media-server-types.js";
import {
  tmdbCollection,
  tmdbExternalIdResult,
  tmdbImage,
  tmdbMovieCollection,
  type TmdbConfig,
  type TmdbMovieCollectionResult,
} from "./tmdb.js";
import { tmdbIds } from "./tmdb-ids.js";

export interface FilmSeriesPart {
  tmdbId: number;
  id?: string;
  name: string;
  year?: string;
  poster?: string;
  released: boolean;
  current: boolean;
  available: Array<"local" | MediaServerKind>;
  availabilityUnknown?: true;
  watched: boolean;
  /** This account's own unfinished download of the film. */
  download?: FilmDownloadState;
  /** Released, known by its IMDb id, confirmed absent and not in this account's queue: the only
   *  parts a client may offer to download. */
  downloadable?: true;
}

export type FilmDownloadState = "queued" | "downloading";

export interface FilmSeries {
  tmdbId: number;
  name: string;
  poster?: string;
  backdrop?: string;
  partial?: true;
  parts: FilmSeriesPart[];
}

export interface FilmSeriesResponse { series: FilmSeries | null }

interface FilmSeriesSourcePart {
  tmdbId: number;
  id?: string;
  /** The IMDb id could not be looked up, which is not the same as the film having none. */
  idUnknown?: true;
  name: string;
  releaseDate?: string;
  posterPath?: string;
}

interface FilmSeriesSource {
  id: number;
  name: string;
  posterPath?: string;
  backdropPath?: string;
  parts: FilmSeriesSourcePart[];
}

export type FilmSeriesLookup =
  | { status: "found"; series: FilmSeriesSource; incomplete?: true }
  | { status: "none" }
  | { status: "failed" };

const SUCCESS_TTL_MS = 7 * 24 * 60 * 60_000;
const FAILURE_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 500;
const IMDB_LOOKUPS_IN_FLIGHT = 4;

interface CacheEntry<T> {
  at: number;
  ttl: number;
  value: T;
}

interface InFlight<T> {
  controller: AbortController;
  waiting: number;
  promise: Promise<T>;
}

const membershipCache = new Map<string, CacheEntry<TmdbMovieCollectionResult>>();
const collectionCache = new Map<string, CacheEntry<FilmSeriesLookup>>();
const membershipInFlight = new Map<string, InFlight<TmdbMovieCollectionResult>>();
const collectionInFlight = new Map<string, InFlight<FilmSeriesLookup>>();

export function clearFilmSeriesCache(): void {
  membershipCache.clear();
  collectionCache.clear();
  for (const entry of membershipInFlight.values()) entry.controller.abort();
  for (const entry of collectionInFlight.values()) entry.controller.abort();
  membershipInFlight.clear();
  collectionInFlight.clear();
}

const remember = <T>(cache: Map<string, CacheEntry<T>>, key: string, entry: CacheEntry<T>) => {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size <= CACHE_LIMIT) return;
  const oldest = cache.keys().next().value;
  if (oldest !== undefined) cache.delete(oldest);
};

const cached = <T>(cache: Map<string, CacheEntry<T>>, key: string, now: number): T | undefined => {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (now - entry.at < entry.ttl) {
    remember(cache, key, entry);
    return entry.value;
  }
  cache.delete(key);
  return undefined;
};

export function cachedFilmSeriesName(
  seriesId: number,
  language: string,
  apiKey: string | undefined,
  now: number,
): string | undefined {
  if (!Number.isInteger(seriesId) || seriesId <= 0) return undefined;
  const prefix = `${seriesId}:${language}:`;
  const cacheKey = apiKey === undefined
    ? [...collectionCache.keys()].find((key) => key.startsWith(prefix))
    : `${prefix}${keyFingerprint(apiKey)}`;
  if (!cacheKey) return undefined;
  const value = cached(collectionCache, cacheKey, now);
  return value?.status === "found" ? value.series.name || undefined : undefined;
}

const throwIfCancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new OutboundError("cancelled");
};

function joinInFlight<T>(entry: InFlight<T>, signal?: AbortSignal): Promise<T> {
  entry.waiting += 1;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = () => {
      if (done) return false;
      done = true;
      signal?.removeEventListener("abort", leave);
      entry.waiting -= 1;
      return true;
    };
    function leave() {
      if (!finish()) return;
      if (entry.waiting === 0) entry.controller.abort();
      reject(new OutboundError("cancelled"));
    }
    if (signal?.aborted) {
      leave();
      return;
    }
    signal?.addEventListener("abort", leave, { once: true });
    entry.promise.then(
      (value) => { if (finish()) resolve(value); },
      (error: unknown) => { if (finish()) reject(error); },
    );
  });
}

function shared<T>(
  cache: Map<string, CacheEntry<T>>,
  inFlight: Map<string, InFlight<T>>,
  key: string,
  now: number,
  ttl: (value: T) => number,
  build: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const hit = cached(cache, key, now);
  if (hit !== undefined) return Promise.resolve(hit);
  let entry = inFlight.get(key);
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const promise = build(controller.signal).then((value) => {
      throwIfCancelled(controller.signal);
      remember(cache, key, { at: now, ttl: ttl(value), value });
      return value;
    });
    const started: InFlight<T> = {
      controller,
      waiting: 0,
      promise: promise.finally(() => {
        if (inFlight.get(key) === started) inFlight.delete(key);
      }),
    };
    started.promise.catch(() => undefined);
    inFlight.set(key, started);
    entry = started;
  }
  return joinInFlight(entry, signal);
}

const resultTtl = (value: { status: string; incomplete?: true }) =>
  value.status === "failed" || value.incomplete ? FAILURE_TTL_MS : SUCCESS_TTL_MS;

export const mapLimit = async <T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

async function collectionLookup(
  collectionId: number,
  language: string,
  deps: FilmSeriesDeps,
  signal: AbortSignal,
): Promise<FilmSeriesLookup> {
  const result = await tmdbCollection(collectionId, deps.tmdb, deps.fetchImpl, signal);
  throwIfCancelled(signal);
  if (result.status !== "found") return result.status === "missing" ? { status: "none" } : { status: "failed" };
  let incomplete = false;
  const parts = await mapLimit(result.collection.parts, IMDB_LOOKUPS_IN_FLIGHT, async (part) => {
    throwIfCancelled(signal);
    let imdb = tmdbIds.imdbOf("movie", part.tmdbId);
    let idUnknown = false;
    if (imdb === undefined) {
      const external = await tmdbExternalIdResult("movie", part.tmdbId, deps.tmdb, deps.fetchImpl, signal);
      throwIfCancelled(signal);
      if (external.status === "found") imdb = external.imdb;
      if (external.status === "failed") {
        incomplete = true;
        idUnknown = true;
      }
    }
    return {
      ...part,
      ...(typeof imdb === "string" ? { id: imdb } : {}),
      ...(idUnknown ? { idUnknown: true as const } : {}),
    };
  });
  throwIfCancelled(signal);
  return {
    status: "found",
    series: {
      ...result.collection,
      parts,
    },
    // A part whose IMDb id could not be looked up is asked about again soon, not in a week.
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

export interface FilmSeriesDeps {
  tmdb: TmdbConfig;
  fetchImpl?: FetchLike;
  now?: () => number;
  signal?: AbortSignal;
  members?: FilmSeriesMembers;
}

export async function filmSeries(
  tmdbId: number,
  language: string,
  deps: FilmSeriesDeps,
): Promise<FilmSeriesLookup> {
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return { status: "failed" };
  const now = deps.now?.() ?? Date.now();
  const membershipKey = `movie:${tmdbId}`;
  const membership = await shared(
    membershipCache,
    membershipInFlight,
    membershipKey,
    now,
    resultTtl,
    async (signal) => {
      const result = await tmdbMovieCollection(tmdbId, deps.tmdb, deps.fetchImpl, signal);
      // Not awaited: the row is in memory at once and a slow disk must never slow the detail.
      // `record` logs and swallows its own write failure.
      if (result.status === "found" || result.status === "none") {
        void deps.members?.record(
          tmdbId,
          result.status === "found" ? result.collectionId : null,
          deps.now?.() ?? Date.now(),
        );
      }
      return result;
    },
    deps.signal,
  );
  throwIfCancelled(deps.signal);
  if (membership.status !== "found") return membership.status === "none" ? { status: "none" } : { status: "failed" };

  const collectionKey = `${membership.collectionId}:${language}:${keyFingerprint(deps.tmdb.apiKey)}`;
  return shared(
    collectionCache,
    collectionInFlight,
    collectionKey,
    now,
    resultTtl,
    (signal) => collectionLookup(membership.collectionId, language, deps, signal),
    deps.signal,
  );
}

const localDate = (now: number): string => {
  const date = new Date(now);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
};

export interface FilmSeriesFacts {
  currentTmdbId: number;
  now: number;
  owned: ReadonlySet<string>;
  remoteAvailable: ReadonlyMap<number, ReadonlyArray<MediaServerKind>>;
  availabilityUnknown: ReadonlySet<number>;
  watched: (imdb: string) => boolean;
  /** Unfinished film downloads of the viewer by catalogue id. */
  downloads?: ReadonlyMap<string, FilmDownloadState | "landed">;
}

export function composeFilmSeries(series: FilmSeriesSource, facts: FilmSeriesFacts): FilmSeries {
  const today = localDate(facts.now);
  const parts = [...series.parts]
    .sort((left, right) => {
      if (left.releaseDate && right.releaseDate) {
        const date = left.releaseDate.localeCompare(right.releaseDate);
        if (date) return date;
      } else if (left.releaseDate !== right.releaseDate) {
        return left.releaseDate ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    })
    .map((part): FilmSeriesPart => {
      const available: FilmSeriesPart["available"] = [];
      const job = (part.id ? facts.downloads?.get(part.id) : undefined) ?? facts.downloads?.get(`tmdb:${part.tmdbId}`);
      const download = job === "landed" ? undefined : job;
      if (job === "landed" || facts.owned.has(`movie:${part.tmdbId}`)) available.push("local");
      for (const provider of facts.remoteAvailable.get(part.tmdbId) ?? []) {
        if (!available.includes(provider)) available.push(provider);
      }
      const poster = tmdbImage(part.posterPath, "w342");
      const released = Boolean(part.releaseDate && part.releaseDate <= today);
      // A library film bound by an IMDb id is matched through the id pairing, so without the
      // part's own id a copy may be there and go unseen.
      const unknown = facts.availabilityUnknown.has(part.tmdbId) || (part.idUnknown === true && !available.length);
      return {
        tmdbId: part.tmdbId,
        ...(part.id ? { id: part.id } : {}),
        name: part.name,
        ...(part.releaseDate ? { year: part.releaseDate.slice(0, 4) } : {}),
        ...(poster ? { poster } : {}),
        released,
        current: part.tmdbId === facts.currentTmdbId,
        available,
        ...(unknown ? { availabilityUnknown: true as const } : {}),
        watched: Boolean(part.id && facts.watched(part.id)),
        ...(download ? { download } : {}),
        ...(released && part.id && !available.length && !unknown && !download ? { downloadable: true as const } : {}),
      };
    });
  const poster = tmdbImage(series.posterPath, "w342");
  const backdrop = tmdbImage(series.backdropPath, "w1280");
  return {
    tmdbId: series.id,
    name: series.name,
    ...(poster ? { poster } : {}),
    ...(backdrop ? { backdrop } : {}),
    ...(parts.some((part) => part.availabilityUnknown) ? { partial: true as const } : {}),
    parts,
  };
}
