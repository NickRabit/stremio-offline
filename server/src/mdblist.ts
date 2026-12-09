import type { FetchLike } from "./debrid.js";
import { AppError } from "./errors.js";
import { keyFingerprint } from "./key-fingerprint.js";
import { log } from "./logger.js";
import { guardedBody, guardedFetch, OutboundError, retryAfterMs as parseRetryAfter } from "./outbound.js";
import { cancelResponseBody, readLimitedBody } from "./response-body.js";

export interface MdblistRatings {
  /** IMDb's score out of ten, for a title whose catalogue answer carries none. */
  imdb?: number;
  rottenTomatoes?: number;
  metacritic?: number;
  letterboxd?: number;
  /** The title's own page on each site, when MDBList names one that looks right. */
  links?: { rottenTomatoes?: string; metacritic?: string; letterboxd?: string };
}

/** MDBList gives each site's page as a path; only a path of the expected shape becomes a link,
 *  so nothing it sends can point a viewer anywhere but the three sites. */
function siteLink(source: "tomatoes" | "metacritic" | "letterboxd", type: "movie" | "series", url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  if (source === "tomatoes") {
    return /^\/(?:m|tv)\/[A-Za-z0-9_-]+\/?$/.test(url) ? `https://www.rottentomatoes.com${url}` : undefined;
  }
  if (source === "metacritic") {
    const slug = /^\/([a-z0-9-]+)\/?$/.exec(url)?.[1];
    return slug ? `https://www.metacritic.com/${type === "movie" ? "movie" : "tv"}/${slug}/` : undefined;
  }
  return /^\/film\/[a-z0-9-]+\/?$/.test(url) ? `https://letterboxd.com${url.endsWith("/") ? url : `${url}/`}` : undefined;
}

interface CacheEntry {
  expiresAt: number;
  value: MdblistRatings;
}

interface InFlight {
  controller: AbortController;
  promise: Promise<MdblistRatings>;
  waiting: number;
}

const API = "https://api.mdblist.com";
const TIMEOUT_MS = 5_000;
const MAX_JSON_BYTES = 1024 * 1024;
const SUCCESS_TTL_MS = 24 * 60 * 60_000;
const FAILURE_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 2_000;
const DEFAULT_PAUSE_MS = 60 * 60_000;
const MAX_PAUSE_MS = 24 * 60 * 60_000;

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlight>();
let pausedUntil = 0;
let quotaRemaining: number | undefined;
let quotaDay = "";
let warnedQuotaDay = "";

export function resetMdblistCache(): void {
  cache.clear();
  for (const entry of inFlight.values()) entry.controller.abort();
  inFlight.clear();
  pausedUntil = 0;
  quotaRemaining = undefined;
  quotaDay = "";
  warnedQuotaDay = "";
}

const throwIfCancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new OutboundError("cancelled");
};

export const redactMdblist = (text: string, apiKey: string): string =>
  apiKey ? text.split(apiKey).join("[redacted]") : text;

const reasonOf = (error: unknown, apiKey: string) => {
  const reason = error instanceof Error ? error.message : String(error);
  return redactMdblist(reason, apiKey);
};

const finiteInRange = (value: unknown, minimum: number, maximum: number): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum
    ? value
    : undefined;

function parseRatings(value: unknown, type: "movie" | "series"): MdblistRatings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const ratings = (value as { ratings?: unknown }).ratings;
  if (!Array.isArray(ratings)) return {};
  const result: MdblistRatings = {};
  const links: NonNullable<MdblistRatings["links"]> = {};
  for (const raw of ratings) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as { source?: unknown; value?: unknown; url?: unknown };
    if (typeof row.source !== "string") continue;
    if (row.source === "imdb" && result.imdb === undefined) {
      const score = finiteInRange(row.value, 0, 10);
      if (score !== undefined && score > 0) result.imdb = Math.round(score * 10) / 10;
    } else if (row.source === "tomatoes" && result.rottenTomatoes === undefined) {
      const score = finiteInRange(row.value, 0, 100);
      if (score === undefined) continue;
      result.rottenTomatoes = Math.round(score);
      const link = siteLink("tomatoes", type, row.url);
      if (link) links.rottenTomatoes = link;
    } else if (row.source === "metacritic" && result.metacritic === undefined) {
      const score = finiteInRange(row.value, 0, 100);
      if (score === undefined) continue;
      result.metacritic = Math.round(score);
      const link = siteLink("metacritic", type, row.url);
      if (link) links.metacritic = link;
    } else if (row.source === "letterboxd" && result.letterboxd === undefined) {
      const score = finiteInRange(row.value, 0, 5);
      if (score === undefined) continue;
      result.letterboxd = Math.round(score * 10) / 10;
      const link = siteLink("letterboxd", type, row.url);
      if (link) links.letterboxd = link;
    }
  }
  return Object.keys(links).length ? { ...result, links } : result;
}

function remember(key: string, value: MdblistRatings, ttl: number, now: number): void {
  cache.delete(key);
  cache.set(key, { expiresAt: now + ttl, value });
  if (cache.size <= CACHE_LIMIT) return;
  const oldest = cache.keys().next().value;
  if (oldest !== undefined) cache.delete(oldest);
}

/** Retry-After in either form the standard allows (seconds or an HTTP date), capped. */
const retryAfterMs = (response: Response, now: number): number =>
  Math.min(MAX_PAUSE_MS, parseRetryAfter(response.headers.get("retry-after"), now) ?? DEFAULT_PAUSE_MS);

const utcDay = (at = Date.now()): string => new Date(at).toISOString().slice(0, 10);

export function mdblistPaused(now = Date.now()): boolean {
  return now < pausedUntil;
}

export function pauseMdblist(retryAfterHeader: string | null, now = Date.now()): void {
  const retryMs = Math.min(MAX_PAUSE_MS, parseRetryAfter(retryAfterHeader, now) ?? DEFAULT_PAUSE_MS);
  pausedUntil = Math.max(pausedUntil, now + retryMs);
}

export function noteMdblistQuota(headers: Headers, now = Date.now()): void {
  const header = headers.get("x-ratelimit-remaining");
  if (header === null || !/^\d+$/.test(header.trim())) return;
  const remaining = Number(header);
  if (!Number.isSafeInteger(remaining) || remaining < 0) return;
  const day = utcDay(now);
  quotaRemaining = remaining;
  quotaDay = day;
  if (remaining < 50 && warnedQuotaDay !== day) {
    warnedQuotaDay = day;
    log("WARN", "MDBList daily quota is running low", { remaining });
  }
}

export function mdblistQuotaLow(now = Date.now()): boolean {
  return quotaRemaining !== undefined && quotaRemaining < 50 && quotaDay === utcDay(now);
}

const lookupUrl = (
  type: "movie" | "series",
  id: { provider: "imdb" | "tmdb"; value: string },
  apiKey: string,
): string => {
  const mediaType = type === "movie" ? "movie" : "show";
  const url = new URL(`${API}/${id.provider}/${mediaType}/${encodeURIComponent(id.value)}`);
  url.searchParams.set("apikey", apiKey);
  return url.toString();
};

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  return JSON.parse(new TextDecoder().decode(await readLimitedBody(response, MAX_JSON_BYTES, signal))) as unknown;
}

type LookupOutcome =
  | { status: number; ratings: MdblistRatings }
  | { status: number; retryMs?: number };

async function runLookup(
  type: "movie" | "series",
  id: { provider: "imdb" | "tmdb"; value: string },
  apiKey: string,
  fetchImpl: FetchLike,
  now: () => number,
  controller: AbortController,
): Promise<MdblistRatings> {
  // guardedBody holds the deadline over the whole lookup -- the host queue, DNS, the
  // response and the body -- so a slow MDBList can never keep the detail open past it.
  const read = async (response: Response, signal: AbortSignal): Promise<LookupOutcome> => {
    noteMdblistQuota(response.headers, now());
    if (response.status === 429) {
      const retryMs = retryAfterMs(response, now());
      pauseMdblist(response.headers.get("retry-after"), now());
      cancelResponseBody(response);
      return { status: 429, retryMs };
    }
    if (!response.ok) {
      cancelResponseBody(response);
      return { status: response.status };
    }
    return { status: response.status, ratings: parseRatings(await readJson(response, signal), type) };
  };
  const url = lookupUrl(type, id, apiKey);
  const options = { signal: controller.signal, deadlineMs: TIMEOUT_MS };
  let status: number | undefined;
  try {
    const outcome = fetchImpl === guardedFetch
      ? await guardedBody(url, {}, read, options)
      : await guardedBody(url, {}, read, options, fetchImpl);
    status = outcome.status;
    if ("ratings" in outcome) {
      remember(cacheKey(type, id, apiKey), outcome.ratings, SUCCESS_TTL_MS, now());
      return outcome.ratings;
    }
    if (outcome.status === 429) {
      return {};
    }
    remember(cacheKey(type, id, apiKey), {}, outcome.status === 404 ? SUCCESS_TTL_MS : FAILURE_TTL_MS, now());
    return {};
  } catch (error) {
    if (controller.signal.aborted) throw new OutboundError("cancelled");
    remember(cacheKey(type, id, apiKey), {}, FAILURE_TTL_MS, now());
    log("DEBUG", "MDBList ratings lookup failed", {
      operation: "ratings",
      type,
      provider: id.provider,
      ...(status !== undefined ? { status } : {}),
      reason: reasonOf(error, apiKey),
    });
    return {};
  }
}

function cacheKey(
  type: "movie" | "series",
  id: { provider: "imdb" | "tmdb"; value: string },
  apiKey: string,
): string {
  const mediaType = type === "movie" ? "movie" : "show";
  return `${id.provider}:${mediaType}:${id.value}:${keyFingerprint(apiKey)}`;
}

function join(entry: InFlight, signal?: AbortSignal): Promise<MdblistRatings> {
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

export async function mdblistRatings(
  type: "movie" | "series",
  id: { provider: "imdb" | "tmdb"; value: string },
  apiKey: string,
  deps: { fetchImpl?: FetchLike; signal?: AbortSignal; now?: () => number } = {},
): Promise<MdblistRatings> {
  throwIfCancelled(deps.signal);
  const keyValue = apiKey.trim();
  if (!keyValue) return {};
  const key = cacheKey(type, id, keyValue);
  const now = deps.now ?? Date.now;
  const current = now();
  if (current < pausedUntil) return {};
  const cached = cache.get(key);
  if (cached && current < cached.expiresAt) return cached.value;
  if (cached) cache.delete(key);

  let entry = inFlight.get(key);
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const promise = runLookup(type, id, keyValue, deps.fetchImpl ?? guardedFetch, now, controller);
    const started: InFlight = {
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
  return join(entry, deps.signal);
}

export async function verifyMdblistKey(apiKey: string, fetchImpl: FetchLike = guardedFetch): Promise<void> {
  const url = new URL(`${API}/user`);
  url.searchParams.set("apikey", apiKey);
  const read = async (response: Response) => {
    noteMdblistQuota(response.headers);
    if (response.status === 429) pauseMdblist(response.headers.get("retry-after"));
    cancelResponseBody(response);
    return response.ok;
  };
  const options = { deadlineMs: TIMEOUT_MS };
  const ok = fetchImpl === guardedFetch
    ? await guardedBody(url.toString(), {}, read, options)
    : await guardedBody(url.toString(), {}, read, options, fetchImpl);
  if (!ok) throw new AppError("MDBList refused the API key.", "err.mdblistKeyRejected");
}
