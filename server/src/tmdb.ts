import { AppError } from "./errors.js";
import { guardedBody, guardedFetch, outbound, OutboundError } from "./outbound.js";
import { log } from "./logger.js";
import { normalizeLanguage } from "./language.js";
import { readLimitedBody } from "./response-body.js";
import { tmdbIds, type TmdbKind } from "./tmdb-ids.js";
import type { FetchLike } from "./debrid.js";
import type { MetaItem } from "./types.js";
import { genreKeys, type TitleFacts } from "./title-facts.js";

export interface TmdbConfig {
  apiKey: string;
  language: string;
  /** Off by default: the catalogue owns the artwork, and swapping it for a second set of
   *  pictures of the same title is churn the reader sees. The landscape artwork work turns
   *  this on; nothing else should. */
  artwork?: boolean;
  /** Adds the year and the original title to the detail, for a caller that checks which title
   *  it is. The catalogue owns both everywhere else. */
  identity?: boolean;
  /** Keeps a movie's running time on the detail, for matching namesakes. */
  runtime?: boolean;
}

const TMDB_API = "https://api.themoviedb.org/3";
const TIMEOUT_MS = 12_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
/** A title search sits between the user and the result list, so it gets a shorter deadline
 *  than a detail lookup whose answer nobody is waiting on. */
const SEARCH_TIMEOUT_MS = 5_000;
const SEASON_CACHE_LIMIT = 500;
/** One season's per-episode rows, read once per catalogue check. */
const SEASON_CACHE_TTL_MS = 6 * 60 * 60_000;

/** How many pictures a stored gallery may hold. The artwork store owns the same cap. */
export const TMDB_GALLERY_LIMIT = 18;
/** Per kind, so one kind of picture cannot crowd the others out of the gallery. */
const GALLERY_PER_KIND = { poster: 8, background: 6, logo: 4 } as const;

export const IMDB_ID = /^tt\d{5,}$/;

/** The sizes TMDB serves. `original` is the full file -- for a hero it is three to eight
 *  times the bytes of w1280 and buys nothing at the widths this interface renders. */
export type TmdbImageSize = "w185" | "w300" | "w342" | "w500" | "w780" | "w1280" | "original";

/** An absolute image URL, or undefined when TMDB has no file for that slot. */
export function tmdbImage(path: string | null | undefined, size: TmdbImageSize): string | undefined {
  return path ? `https://image.tmdb.org/t/p/${size}${path}` : undefined;
}

/** A picture as TMDB names it, never a way to another address. */
const TMDB_FILE = /^\/[\w-]+\.\w+$/;

interface SeasonEpisodeRow {
  airDate: string | null;
  tmdbEpisodeId?: number;
  voteAverage?: number;
  voteCount?: number;
  title?: string;
  overview?: string;
  still?: string;
}
interface SeasonCacheEntry { at: number; episodes: Map<number, SeasonEpisodeRow> }

/** `${tmdbId}:${season}:${language}` against the episode rows it answered, so a check that runs every
 *  few minutes does not ask TMDB again for a season it just read. */
const seasonCache = new Map<string, SeasonCacheEntry>();
const seasonLoads = new Map<string, Promise<Map<number, SeasonEpisodeRow> | undefined>>();

/** Test seam only: forgets the imdb -> tmdb id map and the cached season rows. */
export function clearTmdbCache(): void {
  movieReleaseCache.clear();
  tmdbIds.clear();
  seasonCache.clear();
  seasonLoads.clear();
}

/** A refused title search turns into a wait rather than a retry per title: the scan
 *  asks about hundreds of them, and a 429 answered hundreds of times is what got it
 *  rate-limited in the first place. */
const SEARCH_PAUSE_MAX_MS = 60_000;
const SEARCH_PAUSE_DEFAULT_MS = 10_000;
let searchPausedUntil = 0;

/** Test seam only: forgets the Retry-After wait a 429 asked for. */
export function clearTmdbSearchPause(): void { searchPausedUntil = 0; }

export function tmdbSearchPauseMs(): number {
  return Math.min(SEARCH_PAUSE_MAX_MS, Math.max(
    Math.max(0, searchPausedUntil - Date.now()),
    outbound.closedFor("api.themoviedb.org"),
  ));
}

const reasonOf = (error: unknown, secret?: string) => {
  if (error instanceof SyntaxError) return "Response body is not valid JSON.";
  const reason = error instanceof Error ? error.message : String(error);
  return secret ? reason.split(secret).join("[redacted]") : reason;
};

const tmdbUrl = (path: string, params: Record<string, string>) => {
  const url = new URL(`${TMDB_API}${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
};

const request = (path: string, params: Record<string, string>, fetchImpl: FetchLike, timeoutMs = TIMEOUT_MS) =>
  fetchImpl(tmdbUrl(path, params), { signal: AbortSignal.timeout(timeoutMs) });

const readTmdbJson = async <T>(response: Response, signal?: AbortSignal): Promise<T> =>
  JSON.parse(new TextDecoder().decode(await readLimitedBody(response, MAX_JSON_BYTES, signal))) as T;

const throwIfCancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new OutboundError("cancelled");
};

interface TmdbReply<T> {
  response: Response;
  body?: T;
  parseError?: unknown;
}

async function tmdbReply<T>(
  path: string,
  params: Record<string, string>,
  fetchImpl: FetchLike | undefined,
  signal?: AbortSignal,
): Promise<TmdbReply<T>> {
  const raw = tmdbUrl(path, params);
  if (!signal) {
    const response = await (fetchImpl ?? guardedFetch)(raw, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return { response };
    try {
      return { response, body: await readTmdbJson<T>(response) };
    } catch (error) {
      return { response, parseError: error };
    }
  }

  const read = async (response: Response, readSignal: AbortSignal): Promise<TmdbReply<T>> => {
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { response };
    }
    try {
      return { response, body: await readTmdbJson<T>(response, readSignal) };
    } catch (error) {
      if (readSignal.aborted || !(error instanceof SyntaxError)) throw error;
      return { response, parseError: error };
    }
  };
  const options = { signal, deadlineMs: TIMEOUT_MS };
  const bodyFetch = fetchImpl === guardedFetch ? undefined : fetchImpl;
  return bodyFetch
    ? guardedBody<TmdbReply<T>>(raw, {}, read, options, bodyFetch)
    : guardedBody<TmdbReply<T>>(raw, {}, read, options);
}

/** The seconds TMDB asks the caller to wait, when a refusal carries a `Retry-After`. */
export function tmdbRetryAfterMs(response: Response): number {
  const header = response.headers.get("retry-after");
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

interface TmdbSearchRow {
  id?: number;
  title?: string; name?: string;
  original_title?: string; original_name?: string;
  release_date?: string; first_air_date?: string;
  origin_country?: unknown;
  vote_count?: number;
  poster_path?: string | null; backdrop_path?: string | null;
}

interface TmdbSearchResponse { results?: TmdbSearchRow[] }

interface TmdbExternalIds { imdb_id?: string | null }

interface TmdbImageRow { file_path?: string | null; iso_639_1?: string | null; vote_average?: number }
interface TmdbImages { posters?: TmdbImageRow[]; backdrops?: TmdbImageRow[]; logos?: TmdbImageRow[] }

/** A picture of a chosen title, ready for the artwork store. */
export interface TmdbGalleryPicture { url: string; kind: "poster" | "background" | "logo" }

const mediaType = (type: "movie" | "series") => (type === "movie" ? "movie" : "tv");

const releaseYear = (value?: string): string | undefined => {
  const raw = String(value ?? "").slice(0, 4);
  return /^(19|20)\d{2}$/.test(raw) ? raw : undefined;
};

/** Title search against TMDB. A failed or refused request is an empty list, never a throw:
 *  the caller falls back to the next provider. A year the file states narrows the search. */
export async function tmdbSearch(
  type: "movie" | "series",
  query: string,
  config: TmdbConfig,
  fetchImpl: FetchLike = guardedFetch,
  options: { year?: number; outcome?: { failed: boolean; refused?: boolean } } = {},
): Promise<MetaItem[]> {
  const trimmed = query.trim();
  if (!trimmed || (type !== "movie" && type !== "series")) return [];
  const failed = (refused = false): MetaItem[] => {
    if (options.outcome) options.outcome.failed = true;
    if (options.outcome && refused) options.outcome.refused = true;
    return [];
  };
  if (tmdbSearchPauseMs() > 0) return failed();
  const yearParam: Record<string, string> = options.year != null
    ? (mediaType(type) === "movie" ? { year: String(options.year) } : { first_air_date_year: String(options.year) })
    : {};
  let response: Response;
  try {
    response = await request(`/search/${mediaType(type)}`, {
      api_key: config.apiKey,
      language: config.language,
      query: trimmed,
      page: "1",
      include_adult: "false",
      ...yearParam,
    }, fetchImpl, SEARCH_TIMEOUT_MS);
  } catch (error) {
    log("WARN", "TMDB search failed", { operation: "search", type, reason: reasonOf(error, config.apiKey) });
    return failed();
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      log("WARN", "TMDB search was refused", { operation: "search", type, status: response.status });
      return failed(true);
    }
    if (response.status === 429 || response.status === 503) {
      const asked = tmdbRetryAfterMs(response) || SEARCH_PAUSE_DEFAULT_MS;
      searchPausedUntil = Date.now() + Math.min(asked, SEARCH_PAUSE_MAX_MS);
    }
    log("WARN", "TMDB search failed", { operation: "search", type, status: response.status, retryAfterMs: tmdbRetryAfterMs(response) });
    return failed();
  }
  let body: TmdbSearchResponse;
  try { body = await readTmdbJson<TmdbSearchResponse>(response); }
  catch (error) {
    log("WARN", "TMDB answered with malformed JSON", { operation: "search", type, reason: reasonOf(error, config.apiKey) });
    return failed();
  }
  if (!Array.isArray(body?.results)) {
    log("WARN", "TMDB search answered without results", { operation: "search", type });
    return failed();
  }
  return body.results.flatMap((row) => {
    const id = typeof row.id === "number" ? row.id : undefined;
    const name = mediaType(type) === "movie" ? row.title || row.original_title : row.name || row.original_name;
    if (id == null || !name) return [];
    const date = mediaType(type) === "movie" ? row.release_date : row.first_air_date;
    const year = releaseYear(date);
    const original = mediaType(type) === "movie" ? row.original_title : row.original_name;
    const originCountry = Array.isArray(row.origin_country)
      ? row.origin_country.filter((code): code is string => typeof code === "string" && Boolean(code))
      : [];
    return [{
      id: `tmdb:${id}`,
      type,
      name,
      ...(original && original !== name ? { originalTitle: original } : {}),
      ...(year ? { releaseInfo: year } : {}),
      ...(originCountry.length ? { originCountry } : {}),
      // How many people know this title, and the day it came out: the matcher tells two
      // namesakes apart by the first, and will not bind one that is not out yet.
      ...(typeof row.vote_count === "number" && Number.isFinite(row.vote_count) ? { voteCount: row.vote_count } : {}),
      ...(/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? "")) ? { released: String(date) } : {}),
      ...artworkOf({ poster_path: row.poster_path, backdrop_path: row.backdrop_path }),
    }];
  });
}

export type TmdbExternalIdResult =
  | { status: "found"; imdb: string }
  | { status: "none" }
  | { status: "failed" };

/** The IMDb id behind a TMDB id, including whether TMDB answered no id or failed to answer. */
export async function tmdbExternalIdResult(
  type: "movie" | "series",
  tmdbId: number,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<TmdbExternalIdResult> {
  if ((type !== "movie" && type !== "series") || !Number.isInteger(tmdbId) || tmdbId <= 0) return { status: "failed" };
  const cached = tmdbIds.imdbOf(type, tmdbId);
  if (cached !== undefined) return cached === null ? { status: "none" } : { status: "found", imdb: cached };

  let reply: TmdbReply<TmdbExternalIds>;
  try {
    reply = await tmdbReply<TmdbExternalIds>(
      `/${mediaType(type)}/${tmdbId}/external_ids`,
      { api_key: config.apiKey },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB external id lookup failed", { operation: "external_ids", type, reason: reasonOf(error, config.apiKey) });
    return { status: "failed" };
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (!response.ok) {
    log("WARN", "TMDB external id lookup failed", { operation: "external_ids", type, status: response.status, retryAfterMs: tmdbRetryAfterMs(response) });
    return { status: "failed" };
  }
  let body: TmdbExternalIds;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbExternalIds>(response, signal);
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed JSON", { operation: "external_ids", type, reason: reasonOf(error, config.apiKey) });
    return { status: "failed" };
  }
  const imdb = typeof body?.imdb_id === "string" && IMDB_ID.test(body.imdb_id) ? body.imdb_id : undefined;
  if (!imdb) {
    tmdbIds.rememberNoImdb(type, tmdbId);
    return { status: "none" };
  }
  tmdbIds.rememberPair(type, imdb, tmdbId);
  return { status: "found", imdb };
}

/** The IMDb id behind a TMDB id, when TMDB has one. A refusal, a timeout or an id that is
 *  not an IMDb id answers null rather than a guess. */
export async function tmdbExternalId(
  type: "movie" | "series",
  tmdbId: number,
  config: TmdbConfig,
  fetchImpl: FetchLike = guardedFetch,
): Promise<string | null> {
  const result = await tmdbExternalIdResult(type, tmdbId, config, fetchImpl);
  return result.status === "found" ? result.imdb : null;
}

export interface TmdbPersonCredit {
  id?: number;
  media_type?: string;
  adult?: boolean;
  title?: string;
  name?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  popularity?: number;
  genre_ids?: number[];
  character?: string;
  job?: string;
  episode_count?: number;
}

export interface TmdbPersonResponse {
  id?: number;
  name?: string;
  profile_path?: string | null;
  known_for_department?: string;
  combined_credits?: { cast?: TmdbPersonCredit[]; crew?: TmdbPersonCredit[] };
}

export type TmdbPersonResult =
  | { status: "found"; person: TmdbPersonResponse }
  | { status: "missing" }
  | { status: "failed" };

export async function tmdbPerson(
  tmdbId: number,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<TmdbPersonResult> {
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return { status: "failed" };
  throwIfCancelled(signal);
  let reply: TmdbReply<TmdbPersonResponse>;
  try {
    reply = await tmdbReply<TmdbPersonResponse>(
      `/person/${tmdbId}`,
      {
        api_key: config.apiKey,
        language: config.language,
        append_to_response: "combined_credits",
      },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB person lookup failed", {
      operation: "person",
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (response.status === 404) return { status: "missing" };
  if (!response.ok) {
    log("WARN", "TMDB person lookup failed", {
      operation: "person",
      id: tmdbId,
      status: response.status,
      retryAfterMs: tmdbRetryAfterMs(response),
    });
    return { status: "failed" };
  }
  let body: TmdbPersonResponse;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbPersonResponse>(response, signal);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("TMDB person response is not an object.");
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed JSON", {
      operation: "person",
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  return { status: "found", person: body };
}

export type TmdbMovieCollectionResult =
  | { status: "found"; collectionId: number; facts: TitleFacts }
  | { status: "none"; facts: TitleFacts }
  | { status: "failed"; retryAfterMs?: number };

interface TmdbMovieCollectionResponse {
  belongs_to_collection?: { id?: number } | null;
  genres?: Array<{ id?: number }>;
  runtime?: number | null;
}

export type TmdbSeriesFactsResult =
  | { status: "found"; facts: TitleFacts }
  | { status: "none" }
  | { status: "failed"; retryAfterMs?: number };

interface TmdbSeriesFactsResponse {
  genres?: Array<{ id?: number }>;
  episode_run_time?: number[];
  last_episode_to_air?: { runtime?: number | null } | null;
}

interface TmdbCollectionNameResponse {
  name?: string;
}

/** The collection membership of one movie, without the appended detail sections. */
export async function tmdbMovieCollection(
  tmdbId: number,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<TmdbMovieCollectionResult> {
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return { status: "failed" };
  throwIfCancelled(signal);
  let reply: TmdbReply<TmdbMovieCollectionResponse>;
  try {
    reply = await tmdbReply<TmdbMovieCollectionResponse>(
      `/movie/${tmdbId}`,
      { api_key: config.apiKey, language: config.language },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB movie collection lookup failed", {
      operation: "movie_collection",
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (response.status === 404) return { status: "none", facts: { genres: [] } };
  if (response.status === 429) {
    return { status: "failed", retryAfterMs: tmdbRetryAfterMs(response) || 60_000 };
  }
  if (!response.ok) {
    log("WARN", "TMDB movie collection lookup failed", {
      operation: "movie_collection",
      id: tmdbId,
      status: response.status,
      retryAfterMs: tmdbRetryAfterMs(response),
    });
    return { status: "failed" };
  }
  let body: TmdbMovieCollectionResponse;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbMovieCollectionResponse>(response, signal);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("TMDB movie response is not an object.");
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed movie JSON", {
      operation: "movie_collection",
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const collectionId = body.belongs_to_collection?.id;
  const runtime = typeof body.runtime === "number" && Number.isInteger(body.runtime) && body.runtime > 0
    ? body.runtime
    : undefined;
  const facts: TitleFacts = {
    genres: genreKeys(body.genres?.map((genre) => genre.id)),
    ...(runtime !== undefined ? { runtime } : {}),
  };
  return typeof collectionId === "number" && Number.isInteger(collectionId) && collectionId > 0
    ? { status: "found", collectionId, facts }
    : { status: "none", facts };
}

/** A series' genres and typical episode length, without asking for appended detail sections. */
export async function tmdbSeriesFacts(
  tmdbId: number,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<TmdbSeriesFactsResult> {
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return { status: "failed" };
  throwIfCancelled(signal);
  let reply: TmdbReply<TmdbSeriesFactsResponse>;
  try {
    reply = await tmdbReply<TmdbSeriesFactsResponse>(
      `/tv/${tmdbId}`,
      { api_key: config.apiKey, language: config.language },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB series facts lookup failed", {
      operation: "series_facts",
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (response.status === 404) return { status: "none" };
  if (response.status === 429) {
    return { status: "failed", retryAfterMs: tmdbRetryAfterMs(response) || 60_000 };
  }
  if (!response.ok) {
    log("WARN", "TMDB series facts lookup failed", {
      operation: "series_facts",
      id: tmdbId,
      status: response.status,
      retryAfterMs: tmdbRetryAfterMs(response),
    });
    return { status: "failed" };
  }
  let body: TmdbSeriesFactsResponse;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbSeriesFactsResponse>(response, signal);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("TMDB series response is not an object.");
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed series JSON", {
      operation: "series_facts",
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const episodeRuntime = body.episode_run_time?.find((value) => typeof value === "number" && value > 0);
  const lastRuntime = body.last_episode_to_air?.runtime;
  const runtime = episodeRuntime
    ?? (typeof lastRuntime === "number" && lastRuntime > 0 ? lastRuntime : undefined);
  return {
    status: "found",
    facts: {
      genres: genreKeys(body.genres?.map((genre) => genre.id)),
      ...(runtime !== undefined ? { runtime } : {}),
    },
  };
}

interface TmdbRecommendationsResponse {
  title?: string;
  name?: string;
  recommendations?: {
    results?: Array<{
      id?: number;
      title?: string;
      name?: string;
      release_date?: string;
      first_air_date?: string;
      poster_path?: string | null;
    }>;
  };
}

export type TmdbRecommendationsResult =
  | {
      status: "ok";
      name: string;
      items: Array<{ tmdbId: number; name: string; date?: string; posterPath?: string }>;
    }
  | { status: "none" }
  | { status: "failed" };

/** A title and TMDB's recommendations for it, in one localized detail request. */
export async function tmdbRecommendations(
  type: "movie" | "series",
  tmdbId: number,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<TmdbRecommendationsResult> {
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) return { status: "failed" };
  throwIfCancelled(signal);
  let reply: TmdbReply<TmdbRecommendationsResponse>;
  try {
    reply = await tmdbReply<TmdbRecommendationsResponse>(
      `/${mediaType(type)}/${tmdbId}`,
      { api_key: config.apiKey, language: config.language, append_to_response: "recommendations" },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB recommendations lookup failed", {
      operation: "recommendations",
      type,
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (response.status === 404) return { status: "none" };
  if (!response.ok) {
    log("WARN", "TMDB recommendations lookup failed", {
      operation: "recommendations",
      type,
      id: tmdbId,
      status: response.status,
      retryAfterMs: tmdbRetryAfterMs(response),
    });
    return { status: "failed" };
  }
  let body: TmdbRecommendationsResponse;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbRecommendationsResponse>(response, signal);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("TMDB title response is not an object.");
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed recommendation JSON", {
      operation: "recommendations",
      type,
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const ownName = type === "movie" ? body.title : body.name;
  const name = typeof ownName === "string" ? ownName.trim() : "";
  if (!name) return { status: "failed" };
  const items = (Array.isArray(body.recommendations?.results) ? body.recommendations.results : []).flatMap((item) => {
    if (typeof item?.id !== "number" || !Number.isInteger(item.id) || item.id <= 0) return [];
    const ownItemName = type === "movie" ? item.title : item.name;
    const itemName = typeof ownItemName === "string" ? ownItemName.trim() : "";
    if (!itemName) return [];
    const date = type === "movie" ? item.release_date : item.first_air_date;
    const posterPath = typeof item.poster_path === "string" && item.poster_path ? item.poster_path : undefined;
    return [{
      tmdbId: item.id,
      name: itemName,
      ...(tmdbReleaseDate(date) ? { date } : {}),
      ...(posterPath ? { posterPath } : {}),
    }];
  });
  return { status: "ok", name, items };
}

/** A collection's localized name without loading its parts or external ids. */
export async function tmdbCollectionName(
  collectionId: number,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!Number.isInteger(collectionId) || collectionId <= 0 || !config.apiKey) return undefined;
  throwIfCancelled(signal);
  let reply: TmdbReply<TmdbCollectionNameResponse>;
  try {
    reply = await tmdbReply<TmdbCollectionNameResponse>(
      `/collection/${collectionId}`,
      { api_key: config.apiKey, language: config.language },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB collection name lookup failed", {
      operation: "collection_name",
      id: collectionId,
      reason: reasonOf(error, config.apiKey),
    });
    return undefined;
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (response.status === 404) return undefined;
  if (!response.ok) {
    log("WARN", "TMDB collection name lookup failed", {
      operation: "collection_name",
      id: collectionId,
      status: response.status,
      retryAfterMs: tmdbRetryAfterMs(response),
    });
    return undefined;
  }
  let body: TmdbCollectionNameResponse;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbCollectionNameResponse>(response, signal);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("TMDB collection response is not an object.");
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed collection JSON", {
      operation: "collection_name",
      id: collectionId,
      reason: reasonOf(error, config.apiKey),
    });
    return undefined;
  }
  return typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined;
}

export interface TmdbCollection {
  id: number;
  name: string;
  posterPath?: string;
  backdropPath?: string;
  parts: Array<{ tmdbId: number; name: string; releaseDate?: string; posterPath?: string }>;
}

export type TmdbCollectionResult =
  | { status: "found"; collection: TmdbCollection }
  | { status: "missing" }
  | { status: "failed" };

interface TmdbCollectionPart {
  id?: number;
  media_type?: string;
  title?: string;
  name?: string;
  release_date?: string;
  poster_path?: string | null;
}

interface TmdbCollectionResponse {
  id?: number;
  name?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  parts?: TmdbCollectionPart[];
}

const tmdbReleaseDate = (value: unknown): string | undefined =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;

/** One TMDB collection in the requested language, with only its movie parts. */
export async function tmdbCollection(
  collectionId: number,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<TmdbCollectionResult> {
  if (!Number.isInteger(collectionId) || collectionId <= 0) return { status: "failed" };
  throwIfCancelled(signal);
  let reply: TmdbReply<TmdbCollectionResponse>;
  try {
    reply = await tmdbReply<TmdbCollectionResponse>(
      `/collection/${collectionId}`,
      { api_key: config.apiKey, language: config.language },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB collection lookup failed", {
      operation: "collection",
      id: collectionId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (response.status === 404) return { status: "missing" };
  if (!response.ok) {
    log("WARN", "TMDB collection lookup failed", {
      operation: "collection",
      id: collectionId,
      status: response.status,
      retryAfterMs: tmdbRetryAfterMs(response),
    });
    return { status: "failed" };
  }
  let body: TmdbCollectionResponse;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbCollectionResponse>(response, signal);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("TMDB collection response is not an object.");
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed collection JSON", {
      operation: "collection",
      id: collectionId,
      reason: reasonOf(error, config.apiKey),
    });
    return { status: "failed" };
  }
  const parts = (Array.isArray(body.parts) ? body.parts : []).flatMap((part) => {
    if (part?.media_type !== "movie" || typeof part.id !== "number" || !Number.isInteger(part.id) || part.id <= 0) return [];
    const name = typeof part.title === "string" && part.title.trim()
      ? part.title.trim()
      : typeof part.name === "string" ? part.name.trim() : "";
    const releaseDate = tmdbReleaseDate(part.release_date);
    const posterPath = typeof part.poster_path === "string" && part.poster_path ? part.poster_path : undefined;
    return [{ tmdbId: part.id, name, ...(releaseDate ? { releaseDate } : {}), ...(posterPath ? { posterPath } : {}) }];
  });
  const name = typeof body.name === "string" ? body.name.trim() : "";
  return {
    status: "found",
    collection: {
      id: typeof body.id === "number" && Number.isInteger(body.id) && body.id > 0 ? body.id : collectionId,
      name,
      ...(typeof body.poster_path === "string" && body.poster_path ? { posterPath: body.poster_path } : {}),
      ...(typeof body.backdrop_path === "string" && body.backdrop_path ? { backdropPath: body.backdrop_path } : {}),
      parts,
    },
  };
}

export interface TmdbPersonHit {
  id?: number;
  name?: string;
  adult?: boolean;
  popularity?: number;
  profile_path?: string | null;
  known_for_department?: string;
  known_for?: Array<{ id?: number; media_type?: string; title?: string; name?: string }>;
}

export type TmdbPersonSearchResult =
  | { status: "found"; results: TmdbPersonHit[] }
  | { status: "failed" };

/** People whose name matches the query, TMDB's own relevance order. */
export async function tmdbSearchPeople(
  query: string,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<TmdbPersonSearchResult> {
  throwIfCancelled(signal);
  let reply: TmdbReply<{ results?: TmdbPersonHit[] }>;
  try {
    reply = await tmdbReply<{ results?: TmdbPersonHit[] }>(
      "/search/person",
      { api_key: config.apiKey, language: config.language, include_adult: "false", query },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB person search failed", { operation: "person-search", reason: reasonOf(error, config.apiKey) });
    return { status: "failed" };
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (!response.ok) {
    log("WARN", "TMDB person search failed", { operation: "person-search", status: response.status, retryAfterMs: tmdbRetryAfterMs(response) });
    return { status: "failed" };
  }
  try {
    if (reply.parseError) throw reply.parseError;
    const body = reply.body ?? await readTmdbJson<{ results?: TmdbPersonHit[] }>(response, signal);
    throwIfCancelled(signal);
    return { status: "found", results: Array.isArray(body?.results) ? body.results : [] };
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed JSON", { operation: "person-search", reason: reasonOf(error, config.apiKey) });
    return { status: "failed" };
  }
}

/** Alternate artwork of one chosen title, deduplicated and bounded. Only called once a
 *  binding has been picked: a per-candidate request would multiply the search cost. */
export async function tmdbGallery(
  type: "movie" | "series",
  id: string,
  config: TmdbConfig,
  fetchImpl: FetchLike = guardedFetch,
  signal?: AbortSignal,
): Promise<TmdbGalleryPicture[]> {
  if (type !== "movie" && type !== "series") return [];
  throwIfCancelled(signal);
  const tmdbId = await resolveId(type, id, config, fetchImpl, signal);
  if (tmdbId == null) return [];
  throwIfCancelled(signal);
  const language = normalizeLanguage(config.language);
  const include = [...new Set([...(language ? [language] : []), "en", "null"])].join(",");
  let reply: TmdbReply<TmdbImages>;
  try {
    reply = await tmdbReply<TmdbImages>(
      `/${mediaType(type)}/${tmdbId}/images`,
      { api_key: config.apiKey, include_image_language: include },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB images lookup failed", { operation: "images", type, reason: reasonOf(error, config.apiKey) });
    return [];
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (!response.ok) {
    log("WARN", "TMDB images lookup failed", { operation: "images", type, status: response.status, retryAfterMs: tmdbRetryAfterMs(response) });
    return [];
  }
  let body: TmdbImages;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbImages>(response, signal);
    throwIfCancelled(signal);
  }
  catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed JSON", { operation: "images", type, reason: reasonOf(error, config.apiKey) });
    return [];
  }
  const rank = (row: TmdbImageRow) => {
    const iso = normalizeLanguage(row.iso_639_1 ?? undefined);
    const languageRank = iso === language ? 2 : iso === "en" ? 1 : 0;
    return languageRank * 1000 + (Number.isFinite(row.vote_average) ? Number(row.vote_average) : 0);
  };
  const seen = new Set<string>();
  const out: TmdbGalleryPicture[] = [];
  const take = (rows: TmdbImageRow[] | undefined, kind: TmdbGalleryPicture["kind"], size: TmdbImageSize) => {
    let taken = 0;
    for (const row of [...(rows ?? [])].sort((a, b) => rank(b) - rank(a))) {
      if (taken >= GALLERY_PER_KIND[kind] || out.length >= TMDB_GALLERY_LIMIT) return;
      const path = row.file_path;
      if (!path || seen.has(path)) continue;
      const url = tmdbImage(path, size);
      if (!url) continue;
      seen.add(path);
      out.push({ url, kind });
      taken += 1;
    }
  };
  take(body.posters, "poster", "w500");
  take(body.backdrops, "background", "w1280");
  take(body.logos, "logo", "w500");
  return out;
}

interface TmdbSeasonEpisode {
  id?: number;
  episode_number?: number;
  air_date?: string | null;
  vote_average?: number;
  vote_count?: number;
  name?: string;
  overview?: string;
  still_path?: string | null;
}
interface TmdbSeason { episodes?: TmdbSeasonEpisode[] }

/** Number-first stand-ins only use these words, so a real "4 Minutes" on episode 4 stays. */
const NUMBER_FIRST_STAND_IN = /^#?(\d+)\.?\s*(?:episode|épisode|episodio|episódio|epizoda|epizóda|epizod|odcinek|folge|díl|diel|časť|серия|эпизод)$/iu;

/** TMDB fills an untranslated episode name with a numbered stand-in ("Epizoda 3", "3. epizoda");
 *  that is no better than the addon's own title, so only a real name counts. */
function episodeTitle(name: string | undefined, episode: number): string | undefined {
  const value = typeof name === "string" ? name.trim() : "";
  if (!value) return undefined;
  const numbered = /^\p{L}+\.?\s*#?\s*(\d+)$/u.exec(value) ?? NUMBER_FIRST_STAND_IN.exec(value);
  return numbered && Number(numbered[1]) === episode ? undefined : value;
}

async function loadTmdbSeason(
  tmdbId: number,
  season: number,
  config: TmdbConfig,
  fetchImpl: FetchLike,
): Promise<Map<number, SeasonEpisodeRow> | undefined> {
  const key = `${tmdbId}:${season}:${config.language ?? ""}`;
  const cached = seasonCache.get(key);
  if (cached && Date.now() - cached.at < SEASON_CACHE_TTL_MS) return cached.episodes;
  const inFlight = seasonLoads.get(key);
  if (inFlight) return inFlight;

  const load = (async () => {
    let response: Response;
    try {
      response = await request(`/tv/${tmdbId}/season/${season}`, { api_key: config.apiKey, language: config.language }, fetchImpl);
    } catch (error) {
      log("WARN", "TMDB season lookup failed", { operation: "season", season, reason: reasonOf(error, config.apiKey) });
      return undefined;
    }
    if (!response.ok) {
      log("WARN", "TMDB season lookup failed", { operation: "season", season, status: response.status });
      return undefined;
    }
    let body: unknown;
    try { body = await readTmdbJson<unknown>(response); }
    catch (error) {
      log("WARN", "TMDB answered with malformed JSON", { operation: "season", season, reason: reasonOf(error, config.apiKey) });
      return undefined;
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray((body as TmdbSeason).episodes)) {
      log("WARN", "TMDB answered with malformed JSON", {
        operation: "season",
        season,
        reason: "TMDB season response has no episodes array.",
      });
      return undefined;
    }

    const episodes = new Map<number, SeasonEpisodeRow>();
    for (const value of (body as TmdbSeason).episodes!) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const row = value as TmdbSeasonEpisode;
      const episode = row.episode_number;
      if (typeof episode !== "number" || !Number.isInteger(episode) || episode < 1) continue;
      episodes.set(episode, {
        airDate: typeof row.air_date === "string" && row.air_date.trim() ? row.air_date.trim() : null,
        ...(typeof row.id === "number" && Number.isInteger(row.id) && row.id > 0 ? { tmdbEpisodeId: row.id } : {}),
        ...(typeof row.vote_average === "number" && Number.isFinite(row.vote_average) && row.vote_average >= 0 && row.vote_average <= 10
          ? { voteAverage: row.vote_average }
          : {}),
        ...(typeof row.vote_count === "number" && Number.isInteger(row.vote_count) && row.vote_count >= 0 ? { voteCount: row.vote_count } : {}),
        ...(episodeTitle(row.name, episode) ? { title: episodeTitle(row.name, episode)! } : {}),
        ...(typeof row.overview === "string" && row.overview.trim() ? { overview: row.overview.trim() } : {}),
        ...(typeof row.still_path === "string" && TMDB_FILE.test(row.still_path) ? { still: tmdbImage(row.still_path, "original")! } : {}),
      });
    }
    if (seasonCache.size > SEASON_CACHE_LIMIT) seasonCache.clear();
    seasonCache.set(key, { at: Date.now(), episodes });
    return episodes;
  })();
  seasonLoads.set(key, load);
  try {
    return await load;
  } finally {
    if (seasonLoads.get(key) === load) seasonLoads.delete(key);
  }
}

/** The per-episode `air_date`s of the named seasons, keyed `${season}:${episode}`. A value is
 *  the raw date or null when TMDB carries the episode without one; a season that cannot be
 *  read is simply absent, so the caller keeps whatever the addon said. */
export async function tmdbSeasonAirDates(
  seriesId: string,
  seasons: number[],
  config: TmdbConfig,
  fetchImpl: FetchLike = guardedFetch,
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const wanted = [...new Set(seasons)].filter((season) => Number.isInteger(season) && season >= 1);
  if (!wanted.length) return out;
  const tmdbId = await resolveId("series", seriesId, config, fetchImpl);
  if (tmdbId == null) return out;
  await Promise.all(wanted.map(async (season) => {
    const episodes = await loadTmdbSeason(tmdbId, season, config, fetchImpl);
    for (const [episode, row] of episodes ?? []) out.set(`${season}:${episode}`, row.airDate);
  }));
  return out;
}

export interface TmdbSeasonStill { episode: number; airDate: string | null; still?: string }

/** Every episode of one season with its picture, where TMDB has one. */
export async function tmdbSeasonStills(
  seriesId: string,
  season: number,
  config: TmdbConfig,
  fetchImpl: FetchLike = guardedFetch,
): Promise<TmdbSeasonStill[]> {
  const tmdbId = await resolveId("series", seriesId, config, fetchImpl);
  if (tmdbId == null) return [];
  const rows = await loadTmdbSeason(tmdbId, season, config, fetchImpl);
  return [...rows ?? []].map(([episode, row]) => ({ episode, airDate: row.airDate, ...(row.still ? { still: row.still } : {}) }));
}

export const EPISODE_RATING_MIN_VOTES = 5;

export interface TmdbSeasonRatings {
  episodes: Array<{ episode: number; airDate: string | null; tmdbEpisodeId: number; rating: number; votes: number }>;
  seasonAirDates: Array<{ episode: number; airDate: string }>;
  /** Every episode number TMDB lists in the season, rated or not, dated or not. */
  episodeNumbers: number[];
  /** The episode names and overviews TMDB has in the asked language; an untranslated one is absent. */
  texts: Array<{ episode: number; airDate: string | null; tmdbEpisodeId?: number; title?: string; overview?: string }>;
}

function calendarDate(value: string | null): string | null {
  const match = value ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= monthDays[month - 1]! ? value : null;
}

export async function tmdbSeasonRatings(
  seriesId: string,
  season: number,
  config: TmdbConfig,
  fetchImpl: FetchLike = guardedFetch,
  signal?: AbortSignal,
): Promise<TmdbSeasonRatings> {
  const empty: TmdbSeasonRatings = { episodes: [], seasonAirDates: [], episodeNumbers: [], texts: [] };
  if (!Number.isInteger(season) || season < 0 || season > 999) return empty;
  throwIfCancelled(signal);
  const tmdbId = await resolveId("series", seriesId, config, fetchImpl, signal);
  throwIfCancelled(signal);
  if (tmdbId == null) return empty;
  const rows = await loadTmdbSeason(tmdbId, season, config, fetchImpl);
  if (!rows) return empty;
  throwIfCancelled(signal);

  const episodes: TmdbSeasonRatings["episodes"] = [];
  const seasonAirDates: TmdbSeasonRatings["seasonAirDates"] = [];
  const texts: TmdbSeasonRatings["texts"] = [];
  const ordered = [...rows].sort(([left], [right]) => left - right);
  for (const [episode, row] of ordered) {
    const airDate = calendarDate(row.airDate);
    if (airDate) seasonAirDates.push({ episode, airDate });
    if (row.title || row.overview) {
      texts.push({
        episode, airDate,
        ...(row.tmdbEpisodeId != null ? { tmdbEpisodeId: row.tmdbEpisodeId } : {}),
        ...(row.title ? { title: row.title } : {}),
        ...(row.overview ? { overview: row.overview } : {}),
      });
    }
    if (row.tmdbEpisodeId == null || row.voteAverage == null || row.voteCount == null || row.voteCount < EPISODE_RATING_MIN_VOTES) continue;
    episodes.push({
      episode,
      airDate,
      tmdbEpisodeId: row.tmdbEpisodeId,
      rating: Math.round(row.voteAverage * 10) / 10,
      votes: row.voteCount,
    });
  }
  return { episodes, seasonAirDates, episodeNumbers: ordered.map(([episode]) => episode), texts };
}

interface TmdbReleaseDates { results?: Array<{ iso_3166_1?: string; release_dates?: Array<{ type?: number; release_date?: string }> }> }
export interface TmdbMovieReleases { theatrical?: string; digital?: string; physical?: string }
const movieReleaseCache = new Map<number, { at: number; releases: TmdbMovieReleases }>();

/** A film's earliest release of each kind across every country, as `YYYY-MM-DD`. Sources
 *  follow the first digital release anywhere, so no region is preferred. TMDB types: 1-3 are
 *  premieres and cinemas, 4 digital, 5 physical. Null when TMDB cannot answer. */
export async function tmdbMovieReleases(movieId: string, config: TmdbConfig, fetchImpl: FetchLike = guardedFetch): Promise<TmdbMovieReleases | null> {
  const tmdbId = await resolveId("movie", movieId, config, fetchImpl);
  if (tmdbId == null) return null;
  const cached = movieReleaseCache.get(tmdbId);
  if (cached && Date.now() - cached.at < SEASON_CACHE_TTL_MS) return cached.releases;
  let response: Response;
  try {
    response = await request(`/movie/${tmdbId}/release_dates`, { api_key: config.apiKey }, fetchImpl);
  } catch (error) {
    log("WARN", "TMDB release dates lookup failed", { operation: "release_dates", id: movieId, reason: reasonOf(error, config.apiKey) });
    return null;
  }
  if (!response.ok) {
    log("WARN", "TMDB release dates lookup failed", { operation: "release_dates", id: movieId, status: response.status });
    return null;
  }
  let body: TmdbReleaseDates;
  try { body = await readTmdbJson<TmdbReleaseDates>(response); }
  catch (error) {
    log("WARN", "TMDB answered with malformed JSON", { operation: "release_dates", id: movieId, reason: reasonOf(error, config.apiKey) });
    return null;
  }
  const releases: TmdbMovieReleases = {};
  const keep = (kind: keyof TmdbMovieReleases, value: string) => { if (!releases[kind] || value < releases[kind]!) releases[kind] = value; };
  for (const country of body.results ?? []) {
    for (const row of country.release_dates ?? []) {
      const day = typeof row.release_date === "string" ? row.release_date.slice(0, 10) : "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      if (row.type === 4) keep("digital", day);
      else if (row.type === 5) keep("physical", day);
      else if (row.type === 1 || row.type === 2 || row.type === 3) keep("theatrical", day);
    }
  }
  if (movieReleaseCache.size > SEASON_CACHE_LIMIT) movieReleaseCache.clear();
  movieReleaseCache.set(tmdbId, { at: Date.now(), releases });
  return releases;
}

interface TmdbDetail {
  title?: string; original_title?: string;
  name?: string; original_name?: string;
  overview?: string;
  release_date?: string; first_air_date?: string;
  poster_path?: string | null; backdrop_path?: string | null;
  runtime?: number | null;
}

interface TmdbFind {
  movie_results?: Array<{ id?: number }>;
  tv_results?: Array<{ id?: number }>;
}

interface TmdbVideos {
  results?: Array<{ key?: string; name?: string; site?: string; type?: string; official?: boolean; iso_639_1?: string | null }>;
}

/** Verifies the key. Throws AppError("…", "err.tmdbKeyRejected") when TMDB refuses it. */
export async function verifyTmdbKey(apiKey: string, fetchImpl: FetchLike = guardedFetch): Promise<void> {
  const response = await request("/configuration", { api_key: apiKey }, fetchImpl);
  if (!response.ok) throw new AppError("TMDB refused the API key.", "err.tmdbKeyRejected");
}

async function resolveId(
  type: string,
  id: string,
  config: TmdbConfig,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
  outcome?: { failed: boolean },
): Promise<number | null> {
  throwIfCancelled(signal);
  const direct = /^tmdb:(\d+)$/.exec(id);
  if (direct) return Number(direct[1]);

  // A catalogue chooses its own ids, and an addon that groups titles by source prefixes
  // them: `mpa:webshare-index:tt2709692`. The IMDb id is the last segment, and without
  // reading it here the title gets no overview, no genres and no backdrop.
  const imdb = /(?:^|:)(tt\d+)$/.exec(id)?.[1];
  if (!imdb) return null;

  const kind: TmdbKind | undefined = type === "movie" ? "movie" : type === "series" ? "series" : undefined;
  const cached = kind ? tmdbIds.tmdbOf(kind, imdb) : undefined;
  if (cached !== undefined) return cached;

  let reply: TmdbReply<TmdbFind>;
  try {
    reply = await tmdbReply<TmdbFind>(
      `/find/${encodeURIComponent(imdb)}`,
      { api_key: config.apiKey, language: config.language, external_source: "imdb_id" },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB id lookup failed", { operation: "find", type, id: imdb, reason: reasonOf(error, config.apiKey) });
    if (outcome) outcome.failed = true;
    return null;
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (!response.ok) {
    log("WARN", "TMDB id lookup failed", { operation: "find", type, id: imdb, status: response.status });
    if (outcome) outcome.failed = true;
    return null;
  }

  let body: TmdbFind;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbFind>(response, signal);
  }
  catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed JSON", { operation: "find", type, id: imdb, reason: reasonOf(error, config.apiKey) });
    if (outcome) outcome.failed = true;
    return null;
  }

  const results = type === "movie" ? body.movie_results : body.tv_results;
  const found = results?.[0]?.id;
  const resolved = typeof found === "number" && Number.isInteger(found) && found > 0 ? found : null;
  throwIfCancelled(signal);
  if (kind) {
    if (resolved === null) tmdbIds.rememberNoTmdb(kind, imdb);
    else tmdbIds.rememberPair(kind, imdb, resolved);
  }
  return resolved;
}

export type TmdbFindResult =
  | { status: "found"; tmdbId: number }
  | { status: "none" }
  | { status: "failed" };

/** The TMDB title behind a TVDB id. */
export async function tmdbFindTvdb(
  type: "movie" | "series",
  tvdbId: string,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
): Promise<TmdbFindResult> {
  const failed = (fields: Record<string, unknown>): TmdbFindResult => {
    log("WARN", "TMDB id lookup failed", { operation: "find", source: "tvdb", type, ...fields });
    return { status: "failed" };
  };
  try {
    const { response, body, parseError } = await tmdbReply<TmdbFind>(
      `/find/${encodeURIComponent(tvdbId)}`,
      { api_key: config.apiKey, language: config.language, external_source: "tvdb_id" },
      fetchImpl,
    );
    if (response.status === 404) return { status: "none" };
    if (!response.ok) return failed({ status: response.status });
    if (parseError) throw parseError;
    const found = (type === "movie" ? body?.movie_results : body?.tv_results)?.[0]?.id;
    return typeof found === "number" && Number.isInteger(found) && found > 0 ? { status: "found", tmdbId: found } : { status: "none" };
  } catch (error) {
    return failed({ reason: reasonOf(error, config.apiKey) });
  }
}

/** The TMDB id a catalogue id resolves to, through the same cached /find as tmdbMeta. */
export function tmdbIdOf(
  type: string,
  id: string,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<number | null> {
  return resolveId(type, id, config, fetchImpl ?? guardedFetch, signal);
}

export interface TmdbTitleExtras {
  originalTitle?: string;
  /** The synopsis in the requested language; TMDB answers an empty one when it has none there. */
  overview?: string;
  originalLanguage?: string;
  voteAverage?: number;
  voteCount?: number;
  createdBy: Array<{ id?: number; name: string; profilePath?: string }>;
  cast: Array<{ id?: number; name: string; character?: string; profilePath?: string; order: number }>;
  crew: Array<{ id?: number; name: string; job: string; profilePath?: string }>;
  recommendations: Array<{ tmdbId: number; name: string; date?: string; posterPath?: string }>;
  videos: Array<{ key: string; name: string; type: string; site: string; official?: boolean; language?: string }>;
  /** Certifications by ISO 3166-1 region, first non-empty one per region. */
  certifications: Record<string, string>;
  seasons: Array<{ season: number; posterPath?: string; episodeCount?: number }>;
}

interface TmdbExtraCredit {
  id?: number;
  name?: string;
  character?: string;
  job?: string;
  profile_path?: string | null;
  order?: number;
  roles?: Array<{ character?: string }>;
  jobs?: Array<{ job?: string }>;
}

interface TmdbExtraResponse {
  overview?: string;
  original_title?: string;
  original_name?: string;
  original_language?: string;
  vote_average?: number;
  vote_count?: number;
  created_by?: TmdbExtraCredit[];
  credits?: { cast?: TmdbExtraCredit[]; crew?: TmdbExtraCredit[] };
  aggregate_credits?: { cast?: TmdbExtraCredit[]; crew?: TmdbExtraCredit[] };
  recommendations?: {
    results?: Array<{
      id?: number;
      title?: string;
      name?: string;
      release_date?: string;
      first_air_date?: string;
      poster_path?: string | null;
    }>;
  };
  release_dates?: {
    results?: Array<{
      iso_3166_1?: string;
      release_dates?: Array<{ certification?: string; type?: number }>;
    }>;
  };
  content_ratings?: {
    results?: Array<{ iso_3166_1?: string; rating?: string }>;
  };
  videos?: TmdbVideos;
  seasons?: Array<{ season_number?: number; poster_path?: string | null; episode_count?: number }>;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const profilePath = (value: unknown): string | undefined => text(value);

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const personId = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;

/** One request: the title details with every extras section TMDB can append. */
export async function tmdbTitleExtras(
  type: "movie" | "series",
  tmdbId: number,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
  signal?: AbortSignal,
): Promise<TmdbTitleExtras | null> {
  throwIfCancelled(signal);
  const append = type === "movie"
    ? "credits,recommendations,release_dates,videos"
    : "aggregate_credits,recommendations,content_ratings,videos";
  const language = normalizeLanguage(config.language);
  const includeVideoLanguage = [...new Set([...(language ? [language] : []), "en", "null"])].join(",");
  let reply: TmdbReply<TmdbExtraResponse>;
  try {
    reply = await tmdbReply<TmdbExtraResponse>(
      `/${mediaType(type)}/${tmdbId}`,
      {
        api_key: config.apiKey,
        language: config.language,
        append_to_response: append,
        include_video_language: includeVideoLanguage,
      },
      fetchImpl ?? guardedFetch,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB title extras lookup failed", {
      operation: "extras",
      type,
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return null;
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (!response.ok) {
    log("WARN", "TMDB title extras lookup failed", {
      operation: "extras",
      type,
      id: tmdbId,
      status: response.status,
      retryAfterMs: tmdbRetryAfterMs(response),
    });
    return null;
  }

  let body: TmdbExtraResponse;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbExtraResponse>(response, signal);
    if (!body || typeof body !== "object") throw new Error("TMDB title extras response is not an object.");
    throwIfCancelled(signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed JSON", {
      operation: "extras",
      type,
      id: tmdbId,
      reason: reasonOf(error, config.apiKey),
    });
    return null;
  }

  const credits = type === "movie" ? body.credits : body.aggregate_credits;
  const cast = (Array.isArray(credits?.cast) ? credits.cast : []).flatMap((row) => {
    const name = text(row.name);
    if (!name) return [];
    const character = type === "movie" ? text(row.character) : text(row.roles?.[0]?.character);
    return [{
      name,
      ...(personId(row.id) ? { id: personId(row.id) } : {}),
      ...(character ? { character } : {}),
      ...(profilePath(row.profile_path) ? { profilePath: profilePath(row.profile_path) } : {}),
      order: typeof row.order === "number" && Number.isFinite(row.order) ? row.order : Number.MAX_SAFE_INTEGER,
    }];
  });
  const crew = (Array.isArray(credits?.crew) ? credits.crew : []).flatMap((row) => {
    const name = text(row.name);
    if (!name) return [];
    const jobs = type === "movie"
      ? [text(row.job)].filter((job): job is string => Boolean(job))
      : (Array.isArray(row.jobs) ? row.jobs.flatMap((entry) => text(entry.job) ?? []) : []);
    return jobs.map((job) => ({
      name,
      job,
      ...(personId(row.id) ? { id: personId(row.id) } : {}),
      ...(profilePath(row.profile_path) ? { profilePath: profilePath(row.profile_path) } : {}),
    }));
  });
  const createdBy = type === "series" && Array.isArray(body.created_by)
    ? body.created_by.flatMap((row) => {
      const name = text(row.name);
      if (!name) return [];
      return [{
        name,
        ...(personId(row.id) ? { id: personId(row.id) } : {}),
        ...(profilePath(row.profile_path) ? { profilePath: profilePath(row.profile_path) } : {}),
      }];
    })
    : [];
  const recommendations = (Array.isArray(body.recommendations?.results) ? body.recommendations.results : []).flatMap((row) => {
    const name = text(row.title) ?? text(row.name);
    if (!name || typeof row.id !== "number" || !Number.isInteger(row.id)) return [];
    const date = text(row.release_date) ?? text(row.first_air_date);
    return [{
      tmdbId: row.id,
      name,
      ...(date ? { date } : {}),
      ...(profilePath(row.poster_path) ? { posterPath: profilePath(row.poster_path) } : {}),
    }];
  });
  const videos = (Array.isArray(body.videos?.results) ? body.videos.results : []).flatMap((row) => {
    const key = text(row.key);
    const name = text(row.name);
    const type = text(row.type);
    const site = text(row.site);
    if (!key || !name || !type || !site) return [];
    const videoLanguage = normalizeLanguage(row.iso_639_1 ?? undefined);
    return [{
      key,
      name,
      type,
      site,
      ...(typeof row.official === "boolean" ? { official: row.official } : {}),
      ...(videoLanguage ? { language: videoLanguage } : {}),
    }];
  });
  const seasons = type === "series" && Array.isArray(body.seasons)
    ? body.seasons.flatMap((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return [];
      if (typeof row.season_number !== "number" || !Number.isInteger(row.season_number) || row.season_number < 0) return [];
      return [{
        season: row.season_number,
        ...(text(row.poster_path) ? { posterPath: text(row.poster_path) } : {}),
        ...(typeof row.episode_count === "number" && Number.isInteger(row.episode_count) && row.episode_count >= 0
          ? { episodeCount: row.episode_count }
          : {}),
      }];
    }).sort((left, right) => left.season - right.season)
    : [];

  const certifications: Record<string, string> = {};
  if (type === "movie") {
    const preference = new Map([[3, 0], [4, 1], [5, 2], [6, 3], [2, 4], [1, 5]]);
    for (const country of Array.isArray(body.release_dates?.results) ? body.release_dates.results : []) {
      const region = text(country.iso_3166_1);
      if (!region || certifications[region]) continue;
      const rows = (Array.isArray(country.release_dates) ? country.release_dates : [])
        .map((row, index) => ({ row, index }))
        .sort((left, right) =>
          (preference.get(left.row.type ?? -1) ?? 6) - (preference.get(right.row.type ?? -1) ?? 6)
          || left.index - right.index);
      const certification = rows.flatMap(({ row }) => [text(row.certification)]).find(Boolean);
      if (certification) certifications[region] = certification;
    }
  } else {
    for (const row of Array.isArray(body.content_ratings?.results) ? body.content_ratings.results : []) {
      const region = text(row.iso_3166_1);
      const certification = text(row.rating);
      if (region && certification && !certifications[region]) certifications[region] = certification;
    }
  }

  return {
    ...(text(type === "movie" ? body.original_title : body.original_name) ? {
      originalTitle: text(type === "movie" ? body.original_title : body.original_name),
    } : {}),
    ...(text(body.original_language) ? { originalLanguage: text(body.original_language) } : {}),
    ...(text(body.overview) ? { overview: text(body.overview) } : {}),
    ...(finiteNumber(body.vote_average) != null ? { voteAverage: finiteNumber(body.vote_average) } : {}),
    ...(finiteNumber(body.vote_count) != null ? { voteCount: finiteNumber(body.vote_count) } : {}),
    createdBy,
    cast,
    crew,
    recommendations,
    videos,
    certifications,
    seasons,
  };
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

export async function tmdbTrailer(
  type: "movie" | "series",
  id: string,
  config: TmdbConfig,
  fetchImpl: FetchLike = guardedFetch,
  signal?: AbortSignal,
): Promise<{ youtubeId: string; title?: string } | null> {
  throwIfCancelled(signal);
  const tmdbId = await resolveId(type, id, config, fetchImpl, signal);
  if (tmdbId == null) return null;
  throwIfCancelled(signal);
  let reply: TmdbReply<TmdbVideos>;
  try {
    reply = await tmdbReply<TmdbVideos>(
      `/${type === "movie" ? "movie" : "tv"}/${tmdbId}/videos`,
      { api_key: config.apiKey, language: config.language },
      fetchImpl,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB trailer lookup failed", { operation: "videos", type, id, reason: reasonOf(error, config.apiKey) });
    return null;
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (!response.ok) {
    log("WARN", "TMDB trailer lookup failed", { operation: "videos", type, id, status: response.status });
    return null;
  }
  let body: TmdbVideos;
  try {
    if (reply.parseError) throw reply.parseError;
    body = reply.body ?? await readTmdbJson<TmdbVideos>(response, signal);
    throwIfCancelled(signal);
  }
  catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed JSON", { operation: "videos", type, id, reason: reasonOf(error, config.apiKey) });
    return null;
  }
  const language = normalizeLanguage(config.language);
  const candidates = (body.results ?? []).filter((video) => video.site === "YouTube" && video.type === "Trailer" && YOUTUBE_ID.test(video.key ?? ""));
  if (!candidates.length) return null;
  const score = (video: typeof candidates[number]) =>
    (video.official ? 4 : 0) + (normalizeLanguage(video.iso_639_1 ?? undefined) === language ? 2 : 0) + (normalizeLanguage(video.iso_639_1 ?? undefined) === "en" ? 1 : 0);
  const selected = candidates.reduce((best, video) => score(video) > score(best) ? video : best);
  return { youtubeId: selected.key!, ...(selected.name ? { title: selected.name } : {}) };
}

const artworkOf = (detail: TmdbDetail): Pick<MetaItem, "poster" | "background"> => {
  const poster = tmdbImage(detail.poster_path, "w500");
  const background = tmdbImage(detail.backdrop_path, "w1280");
  return {
    ...(poster ? { poster } : {}),
    ...(background ? { background } : {}),
  };
};

const toMetaItem = (type: string, id: string, detail: TmdbDetail, config: TmdbConfig): MetaItem => {
  const name = (type === "movie" ? detail.title || detail.original_title : detail.name || detail.original_name) ?? "";
  const nameLanguage = normalizeLanguage(config.language);
  // The description is the only field the addon cannot give in the interface language: a
  // year reads the same everywhere, genres are three words nobody opened the panel for, and
  // the artwork is already painted. Replacing any of them late is movement without value.
  // fillMissingMeta takes all of it from the addon.
  return {
    id, type, name,
    ...(detail.overview ? { description: detail.overview } : {}),
    ...(nameLanguage ? { nameLanguage } : {}),
    ...(config.artwork ? artworkOf(detail) : {}),
    ...(config.identity ? identityOf(type, name, detail) : {}),
    ...(config.runtime && type === "movie" && typeof detail.runtime === "number"
      && Number.isFinite(detail.runtime) && detail.runtime > 0 ? { runtime: `${detail.runtime} min` } : {}),
  };
};

const identityOf = (type: string, name: string, detail: TmdbDetail): Pick<MetaItem, "originalTitle" | "releaseInfo"> => {
  const original = type === "movie" ? detail.original_title : detail.original_name;
  const year = releaseYear(type === "movie" ? detail.release_date : detail.first_air_date);
  return {
    ...(original && original !== name ? { originalTitle: original } : {}),
    ...(year ? { releaseInfo: year } : {}),
  };
};

/** Metadata for one title, or null when TMDB does not know it. Never throws for a
 *  missing title; a transport failure is logged, answered with null and marked on `outcome`,
 *  so a caller can tell "TMDB does not know it" from "TMDB did not answer". */
export async function tmdbMeta(type: string, id: string, config: TmdbConfig, fetchImpl?: FetchLike, signal?: AbortSignal, outcome?: { failed: boolean }): Promise<MetaItem | null> {
  if (type !== "movie" && type !== "series") return null;
  throwIfCancelled(signal);
  const tmdbId = await resolveId(type, id, config, fetchImpl ?? guardedFetch, signal, outcome);
  if (tmdbId == null) return null;

  let reply: TmdbReply<TmdbDetail>;
  try {
    reply = await tmdbReply<TmdbDetail>(`/${type === "movie" ? "movie" : "tv"}/${tmdbId}`, { api_key: config.apiKey, language: config.language }, fetchImpl, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB request failed", { operation: "meta", type, id, reason: reasonOf(error, config.apiKey) });
    if (outcome) outcome.failed = true;
    return null;
  }
  const { response } = reply;
  throwIfCancelled(signal);
  if (response.status === 404) return null;
  if (!response.ok) {
    log("WARN", "TMDB request failed", { operation: "meta", type, id, status: response.status });
    if (outcome) outcome.failed = true;
    return null;
  }

  try {
    if (reply.parseError) throw reply.parseError;
    const body = reply.body ?? await readTmdbJson<TmdbDetail>(response, signal);
    throwIfCancelled(signal);
    return toMetaItem(type, id, body, config);
  }
  catch (error) {
    if (signal?.aborted) throw error;
    log("WARN", "TMDB answered with malformed JSON", { operation: "meta", type, id, reason: reasonOf(error, config.apiKey) });
    if (outcome) outcome.failed = true;
    return null;
  }
}
