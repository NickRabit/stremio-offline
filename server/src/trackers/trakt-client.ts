import type { FetchLike } from "../debrid.js";
import { guardedFetch } from "../outbound.js";
import { readLimitedBody, ResponseTooLargeError } from "../response-body.js";
import { sharesId } from "./outbox.js";
import type { OutboxEntry, TrackerTokens } from "./types.js";

const AUTH_BASE = "https://auth.trakt.tv";
const API_BASE = "https://api.trakt.tv";
const MAX_JSON_BYTES = 256 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024;

export interface Page<T> {
  items: T[];
  pageCount: number;
  dropped: number;
}

export interface TraktIds {
  imdb?: string;
  tmdb?: number;
}

export interface TraktWatchedMovie {
  plays: number;
  lastWatchedAt?: string;
  movie: { ids: TraktIds };
}

export interface TraktWatchedShow {
  show: { ids: TraktIds };
  seasons: Array<{
    number: number;
    episodes: Array<{
      number: number;
      plays: number;
      lastWatchedAt?: string;
    }>;
  }>;
}

export interface TraktHistoryEvent {
  watchedAt?: string;
  movie?: { ids: TraktIds };
  show?: { ids: TraktIds };
  episode?: { season: number; number: number };
}

export interface TraktActivities {
  moviesWatchedAt?: string;
  episodesWatchedAt?: string;
  watchlistAt?: string;
}

export interface TraktWatchlistMovie {
  listedAt: string;
  movie: { title: string; year?: number; ids: TraktIds };
}

export interface TraktWatchlistShow {
  listedAt: string;
  show: { title: string; year?: number; ids: TraktIds };
}

export type TraktWatchlistItem = TraktWatchlistMovie | TraktWatchlistShow;

export interface TraktClientOptions {
  clientId: () => string | undefined;
  fetch?: FetchLike;
  userAgent: string;
}

export class TraktError extends Error {
  constructor(
    readonly status: number,
    readonly code: "unauthorized" | "limit" | "rate" | "refused" | "rejected" | "network" | "server",
    readonly retryAfterMs?: number,
  ) {
    super(`Trakt request failed: ${code}`);
    this.name = "TraktError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function retryAfter(response: Response): number | undefined {
  const header = response.headers.get("retry-after")?.trim();
  if (!header || !/^\d+(?:\.\d+)?$/.test(header)) return undefined;
  return Number(header) * 1000;
}

function tokenCount(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!isRecord(value)) return 0;
  return Object.values(value).reduce<number>((sum, item) =>
    sum + (Array.isArray(item) ? item.length : typeof item === "number" && Number.isFinite(item) ? item : 0), 0);
}

function historyBody(entries: readonly OutboxEntry[], withWatchedAt: boolean) {
  const movies: Array<{ ids: OutboxEntry["ids"]; watched_at?: string }> = [];
  const shows = new Map<string, {
    ids: OutboxEntry["ids"];
    seasons: Map<number, Array<{ number: number; watched_at?: string }>>;
  }>();
  for (const entry of entries) {
    const watchedAt = withWatchedAt ? { watched_at: entry.watchedAt } : {};
    if (entry.kind === "movie") {
      movies.push({ ids: entry.ids, ...watchedAt });
      continue;
    }
    const key = JSON.stringify(entry.ids);
    let show = shows.get(key);
    if (!show) {
      show = { ids: entry.ids, seasons: new Map() };
      shows.set(key, show);
    }
    const episodes = show.seasons.get(entry.season) ?? [];
    episodes.push({ number: entry.episode, ...watchedAt });
    show.seasons.set(entry.season, episodes);
  }
  return {
    movies,
    shows: [...shows.values()].map((show) => ({
      ids: show.ids,
      seasons: [...show.seasons.entries()].map(([number, episodes]) => ({ number, episodes })),
    })),
  };
}

function watchlistBody(entries: readonly OutboxEntry[]) {
  return {
    movies: entries.filter((entry) => entry.kind === "movie").map((entry) => ({ ids: entry.ids })),
    shows: entries.filter((entry) => entry.kind === "show").map((entry) => ({ ids: entry.ids })),
  };
}

function watchlistNotFound(value: Record<string, unknown>, entries: readonly OutboxEntry[]): OutboxEntry[] {
  const notFound = value.not_found;
  if (!isRecord(notFound)) return [];
  const matches: OutboxEntry[] = [];
  for (const [field, kind] of [["movies", "movie"], ["shows", "show"]] as const) {
    const items = notFound[field];
    if (items === undefined) continue;
    if (!Array.isArray(items)) return [];
    for (const item of items) {
      if (!isRecord(item)) return [];
      const ids = idsOf(item.ids);
      if (!ids) return [];
      for (const entry of entries) {
        if (entry.kind === kind && sharesId(entry.ids, ids) && !matches.includes(entry)) matches.push(entry);
      }
    }
  }
  return matches;
}

const finiteNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

interface ParseResult<T> {
  value?: T;
  dropped: number;
}

function idsOf(value: unknown): TraktIds | undefined {
  if (!isRecord(value)) return undefined;
  const imdb = typeof value.imdb === "string" && /^tt\d+$/.test(value.imdb) ? value.imdb : undefined;
  const tmdb = finiteNonNegativeInteger(value.tmdb) && value.tmdb > 0 ? value.tmdb : undefined;
  return imdb || tmdb !== undefined ? { ...(imdb ? { imdb } : {}), ...(tmdb !== undefined ? { tmdb } : {}) } : undefined;
}

function watchedMovie(value: unknown): ParseResult<TraktWatchedMovie> {
  if (!isRecord(value) || !finiteNonNegativeInteger(value.plays) || value.plays < 1
    || !isRecord(value.movie) || (value.last_watched_at !== undefined && typeof value.last_watched_at !== "string")) {
    return { dropped: 1 };
  }
  const ids = idsOf(value.movie.ids);
  return ids ? {
    value: {
      plays: value.plays,
      ...(value.last_watched_at !== undefined ? { lastWatchedAt: value.last_watched_at } : {}),
      movie: { ids },
    },
    dropped: 0,
  } : { dropped: 1 };
}

function watchedShow(value: unknown): ParseResult<TraktWatchedShow> {
  if (!isRecord(value) || !isRecord(value.show) || !Array.isArray(value.seasons)) return { dropped: 1 };
  const ids = idsOf(value.show.ids);
  if (!ids) return { dropped: 1 };
  const seasons: TraktWatchedShow["seasons"] = [];
  let dropped = 0;
  for (const rawSeason of value.seasons) {
    if (!isRecord(rawSeason) || !finiteNonNegativeInteger(rawSeason.number) || !Array.isArray(rawSeason.episodes)) {
      dropped += 1;
      continue;
    }
    const episodes: TraktWatchedShow["seasons"][number]["episodes"] = [];
    for (const rawEpisode of rawSeason.episodes) {
      if (!isRecord(rawEpisode) || !finiteNonNegativeInteger(rawEpisode.number)
        || !finiteNonNegativeInteger(rawEpisode.plays) || rawEpisode.plays < 1
        || (rawEpisode.last_watched_at !== undefined && typeof rawEpisode.last_watched_at !== "string")) {
        dropped += 1;
        continue;
      }
      episodes.push({
        number: rawEpisode.number,
        plays: rawEpisode.plays,
        ...(rawEpisode.last_watched_at !== undefined ? { lastWatchedAt: rawEpisode.last_watched_at } : {}),
      });
    }
    seasons.push({ number: rawSeason.number, episodes });
  }
  return { value: { show: { ids }, seasons }, dropped };
}

function historyEvent(value: unknown, kind: "movies" | "episodes"): ParseResult<TraktHistoryEvent> {
  if (!isRecord(value) || (value.watched_at !== undefined && typeof value.watched_at !== "string")) return { dropped: 1 };
  if (kind === "movies") {
    if (!isRecord(value.movie)) return { dropped: 1 };
    const ids = idsOf(value.movie.ids);
    return ids ? {
      value: {
        ...(value.watched_at !== undefined ? { watchedAt: value.watched_at } : {}),
        movie: { ids },
      },
      dropped: 0,
    } : { dropped: 1 };
  }
  if (!isRecord(value.show) || !isRecord(value.episode)
    || !finiteNonNegativeInteger(value.episode.season) || !finiteNonNegativeInteger(value.episode.number)) {
    return { dropped: 1 };
  }
  const ids = idsOf(value.show.ids);
  return ids ? {
    value: {
      ...(value.watched_at !== undefined ? { watchedAt: value.watched_at } : {}),
      show: { ids },
      episode: { season: value.episode.season, number: value.episode.number },
    },
    dropped: 0,
  } : { dropped: 1 };
}

function watchlistItem(value: unknown, kind: "movies" | "shows"): ParseResult<TraktWatchlistItem> {
  if (!isRecord(value) || typeof value.listed_at !== "string") return { dropped: 1 };
  const media = value[kind === "movies" ? "movie" : "show"];
  if (!isRecord(media) || typeof media.title !== "string" || media.title.trim().length === 0) {
    return { dropped: 1 };
  }
  const ids = idsOf(media.ids);
  if (!ids) return { dropped: 1 };
  const details = {
    title: media.title,
    ...(typeof media.year === "number" && Number.isFinite(media.year) ? { year: media.year } : {}),
    ids,
  };
  return kind === "movies"
    ? { value: { listedAt: value.listed_at, movie: details }, dropped: 0 }
    : { value: { listedAt: value.listed_at, show: details }, dropped: 0 };
}

const PAGE_LIMIT = 250;

function latestTimestamp(...values: Array<string | undefined>): string | undefined {
  let chosen: string | undefined;
  let chosenTime = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (value === undefined) continue;
    const time = Date.parse(value);
    if (chosen === undefined || (Number.isFinite(time) && (!Number.isFinite(chosenTime) || time > chosenTime))) {
      chosen = value;
      chosenTime = time;
    }
  }
  return chosen;
}

function parsedPage<T>(body: unknown, parse: (entry: unknown) => ParseResult<T>, response: Response): Page<T> {
  if (!Array.isArray(body)) throw new TraktError(200, "server");
  const items: T[] = [];
  let dropped = 0;
  for (const entry of body) {
    const result = parse(entry);
    if (result.value) items.push(result.value);
    dropped += result.dropped;
  }
  const header = response.headers.get("x-pagination-page-count")?.trim();
  const parsed = header && /^\d+$/.test(header) ? Number(header) : undefined;
  if (parsed !== undefined && Number.isSafeInteger(parsed) && parsed >= 1) return { items, pageCount: parsed, dropped };
  // No usable page count: a full page may have more behind it, so keep reading until a
  // page comes back short rather than take the first one for all of history.
  return { items, pageCount: body.length >= PAGE_LIMIT ? Number.MAX_SAFE_INTEGER : 1, dropped };
}

export class TraktClient {
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: TraktClientOptions) {
    this.fetchImpl = options.fetch ?? guardedFetch;
  }

  private clientId(): string {
    const clientId = this.options.clientId();
    if (typeof clientId !== "string" || clientId.trim().length === 0) throw new TraktError(0, "rejected");
    return clientId;
  }

  private headers(clientId: string, accessToken?: string): Record<string, string> {
    return {
      "content-type": "application/json",
      "trakt-api-version": "2",
      "trakt-api-key": clientId,
      "user-agent": this.options.userAgent,
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    };
  }

  private async request(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new TraktError(0, "network");
    }
  }

  private async json(response: Response, signal?: AbortSignal, limit = MAX_JSON_BYTES): Promise<unknown> {
    try {
      const bytes = await readLimitedBody(response, limit, signal);
      return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof TraktError) throw error;
      if (error instanceof ResponseTooLargeError) throw new TraktError(response.status || 0, "server");
      throw new TraktError(response.status || 0, "server");
    }
  }

  private async error(response: Response, signal?: AbortSignal): Promise<TraktError> {
    if (response.status === 401) return new TraktError(401, "unauthorized");
    if (response.status === 420) return new TraktError(420, "limit");
    if (response.status === 429) return new TraktError(429, "rate", retryAfter(response));
    if (response.status === 403) {
      try {
        const bytes = await readLimitedBody(response, MAX_JSON_BYTES, signal);
        JSON.parse(new TextDecoder().decode(bytes));
      } catch (error) {
        if (signal?.aborted) throw error;
        return new TraktError(403, "refused");
      }
      return new TraktError(403, "rejected");
    }
    if (response.status >= 500) return new TraktError(response.status, "server");
    if (response.status >= 400) return new TraktError(response.status, "rejected");
    return new TraktError(response.status, "server");
  }

  private tokens(value: unknown): TrackerTokens {
    if (!isRecord(value)
      || typeof value.access_token !== "string"
      || typeof value.refresh_token !== "string"
      || typeof value.expires_in !== "number"
      || !Number.isFinite(value.expires_in)) {
      throw new TraktError(200, "server");
    }
    return {
      accessToken: value.access_token,
      refreshToken: value.refresh_token,
      expiresAt: new Date(Date.now() + value.expires_in * 1000).toISOString(),
    };
  }

  async deviceCode(signal?: AbortSignal): Promise<{ deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number }> {
    const clientId = this.clientId();
    const response = await this.request(`${AUTH_BASE}/oauth/device/code`, {
      method: "POST",
      headers: this.headers(clientId),
      body: JSON.stringify({ client_id: clientId }),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    const value = await this.json(response, signal);
    if (!isRecord(value)
      || typeof value.device_code !== "string"
      || typeof value.user_code !== "string"
      || typeof value.verification_url !== "string"
      || typeof value.expires_in !== "number"
      || typeof value.interval !== "number") {
      throw new TraktError(200, "server");
    }
    return {
      deviceCode: value.device_code,
      userCode: value.user_code,
      verificationUrl: value.verification_url,
      expiresIn: value.expires_in,
      interval: value.interval,
    };
  }

  async deviceToken(deviceCode: string, signal?: AbortSignal): Promise<
    { status: "pending" | "slow-down" | "denied" | "expired" } |
    { status: "ok"; tokens: TrackerTokens }
  > {
    const clientId = this.clientId();
    const response = await this.request(`${AUTH_BASE}/oauth/device/token`, {
      method: "POST",
      headers: this.headers(clientId),
      body: JSON.stringify({ code: deviceCode, client_id: clientId }),
    }, signal);
    if (response.status === 200) return { status: "ok", tokens: this.tokens(await this.json(response, signal)) };
    if (response.status === 400) return { status: "pending" };
    if (response.status === 429) return { status: "slow-down" };
    if (response.status === 418) return { status: "denied" };
    if (response.status === 410) return { status: "expired" };
    throw await this.error(response, signal);
  }

  async refresh(refreshToken: string, signal?: AbortSignal): Promise<TrackerTokens> {
    const clientId = this.clientId();
    const response = await this.request(`${AUTH_BASE}/oauth/token`, {
      method: "POST",
      headers: this.headers(clientId),
      body: JSON.stringify({
        refresh_token: refreshToken,
        client_id: clientId,
        grant_type: "refresh_token",
        redirect_uri: "urn:ietf:wg:oauth:2.0:oob",
      }),
    }, signal);
    if (response.status === 400 || response.status === 401) {
      let body: unknown;
      try { body = await this.json(response, signal); }
      catch { body = undefined; }
      if (isRecord(body) && body.error === "invalid_grant") throw new TraktError(response.status, "unauthorized");
      throw response.status === 401 ? new TraktError(401, "unauthorized") : new TraktError(400, "rejected");
    }
    if (!response.ok) throw await this.error(response, signal);
    return this.tokens(await this.json(response, signal));
  }

  async revoke(accessToken: string, signal?: AbortSignal): Promise<void> {
    const clientId = this.clientId();
    const response = await this.request(`${AUTH_BASE}/oauth/revoke`, {
      method: "POST",
      headers: this.headers(clientId, accessToken),
      body: JSON.stringify({ token: accessToken, client_id: clientId }),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
  }

  async me(accessToken: string, signal?: AbortSignal): Promise<{ slug: string; username: string }> {
    const clientId = this.clientId();
    const response = await this.request(`${API_BASE}/users/me`, {
      method: "GET",
      headers: this.headers(clientId, accessToken),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    const value = await this.json(response, signal);
    if (!isRecord(value) || typeof value.username !== "string" || !isRecord(value.ids) || typeof value.ids.slug !== "string") {
      throw new TraktError(200, "server");
    }
    return { slug: value.ids.slug, username: value.username };
  }

  async lastActivities(
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<TraktActivities> {
    const clientId = this.clientId();
    const response = await this.request(`${API_BASE}/sync/last_activities`, {
      method: "GET",
      headers: this.headers(clientId, accessToken),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    const value = await this.json(response, signal, MAX_READ_BYTES);
    if (!isRecord(value)) throw new TraktError(200, "server");
    const movies = isRecord(value.movies) && typeof value.movies.watched_at === "string"
      ? value.movies.watched_at
      : undefined;
    const episodes = isRecord(value.episodes) && typeof value.episodes.watched_at === "string"
      ? value.episodes.watched_at
      : undefined;
    const explicitWatchlist = isRecord(value.watchlist) && typeof value.watchlist.updated_at === "string"
      ? value.watchlist.updated_at
      : undefined;
    const movieWatchlist = isRecord(value.movies) && typeof value.movies.watchlisted_at === "string"
      ? value.movies.watchlisted_at
      : undefined;
    const showWatchlist = isRecord(value.shows) && typeof value.shows.watchlisted_at === "string"
      ? value.shows.watchlisted_at
      : undefined;
    const watchlistAt = explicitWatchlist ?? latestTimestamp(movieWatchlist, showWatchlist);
    return {
      ...(movies ? { moviesWatchedAt: movies } : {}),
      ...(episodes ? { episodesWatchedAt: episodes } : {}),
      ...(watchlistAt !== undefined ? { watchlistAt } : {}),
    };
  }

  async watchedMovies(accessToken: string, page: number, signal?: AbortSignal): Promise<Page<TraktWatchedMovie>> {
    const clientId = this.clientId();
    const response = await this.request(`${API_BASE}/sync/watched/movies?page=${page}&limit=${PAGE_LIMIT}`, {
      method: "GET",
      headers: this.headers(clientId, accessToken),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    return parsedPage(await this.json(response, signal, MAX_READ_BYTES), watchedMovie, response);
  }

  async watchedShows(accessToken: string, page: number, signal?: AbortSignal): Promise<Page<TraktWatchedShow>> {
    const clientId = this.clientId();
    const response = await this.request(`${API_BASE}/sync/watched/shows?page=${page}&limit=${PAGE_LIMIT}`, {
      method: "GET",
      headers: this.headers(clientId, accessToken),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    return parsedPage(await this.json(response, signal, MAX_READ_BYTES), watchedShow, response);
  }

  async watchlist(
    accessToken: string,
    kind: "movies" | "shows",
    page: number,
    signal?: AbortSignal,
  ): Promise<Page<TraktWatchlistItem>> {
    const clientId = this.clientId();
    const response = await this.request(`${API_BASE}/sync/watchlist/${kind}?page=${page}&limit=${PAGE_LIMIT}`, {
      method: "GET",
      headers: this.headers(clientId, accessToken),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    return parsedPage(
      await this.json(response, signal, MAX_READ_BYTES),
      (entry) => watchlistItem(entry, kind),
      response,
    );
  }

  async history(
    accessToken: string,
    kind: "movies" | "episodes",
    startAt: string,
    page: number,
    signal?: AbortSignal,
  ): Promise<Page<TraktHistoryEvent>> {
    const clientId = this.clientId();
    const query = new URLSearchParams({ start_at: startAt, page: String(page), limit: String(PAGE_LIMIT) });
    const response = await this.request(`${API_BASE}/sync/history/${kind}?${query}`, {
      method: "GET",
      headers: this.headers(clientId, accessToken),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    return parsedPage(
      await this.json(response, signal, MAX_READ_BYTES),
      (entry) => historyEvent(entry, kind),
      response,
    );
  }

  async addHistory(
    accessToken: string,
    entries: readonly OutboxEntry[],
    signal?: AbortSignal,
  ): Promise<{ added: number; notFound: number }> {
    const clientId = this.clientId();
    const body = historyBody(entries, true);
    const response = await this.request(`${API_BASE}/sync/history`, {
      method: "POST",
      headers: this.headers(clientId, accessToken),
      body: JSON.stringify(body),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    const value = await this.json(response, signal);
    if (!isRecord(value)) throw new TraktError(200, "server");
    return {
      added: tokenCount(value.added),
      notFound: tokenCount(value.not_found),
    };
  }

  async removeHistory(
    accessToken: string,
    entries: readonly OutboxEntry[],
    signal?: AbortSignal,
  ): Promise<{ removed: number; notFound: number }> {
    const clientId = this.clientId();
    const body = historyBody(entries, false);
    const response = await this.request(`${API_BASE}/sync/history/remove`, {
      method: "POST",
      headers: this.headers(clientId, accessToken),
      body: JSON.stringify(body),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    const value = await this.json(response, signal);
    if (!isRecord(value)) throw new TraktError(200, "server");
    return {
      removed: tokenCount(value.deleted),
      notFound: tokenCount(value.not_found),
    };
  }

  async addWatchlist(
    accessToken: string,
    entries: readonly OutboxEntry[],
    signal?: AbortSignal,
  ): Promise<{ added: number; notFound: number; notFoundEntries: OutboxEntry[] }> {
    const clientId = this.clientId();
    const response = await this.request(`${API_BASE}/sync/watchlist`, {
      method: "POST",
      headers: this.headers(clientId, accessToken),
      body: JSON.stringify(watchlistBody(entries)),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    const value = await this.json(response, signal);
    if (!isRecord(value)) throw new TraktError(200, "server");
    return {
      added: tokenCount(value.added),
      notFound: tokenCount(value.not_found),
      notFoundEntries: watchlistNotFound(value, entries),
    };
  }

  async removeWatchlist(
    accessToken: string,
    entries: readonly OutboxEntry[],
    signal?: AbortSignal,
  ): Promise<{ removed: number; notFound: number }> {
    const clientId = this.clientId();
    const response = await this.request(`${API_BASE}/sync/watchlist/remove`, {
      method: "POST",
      headers: this.headers(clientId, accessToken),
      body: JSON.stringify(watchlistBody(entries)),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
    const value = await this.json(response, signal);
    if (!isRecord(value)) throw new TraktError(200, "server");
    return {
      removed: tokenCount(value.deleted),
      notFound: tokenCount(value.not_found),
    };
  }

  async scrobble(
    accessToken: string,
    action: "start" | "pause",
    item: {
      kind: "movie" | "episode";
      ids: OutboxEntry["ids"];
      season: number;
      episode: number;
      title?: string;
      year?: number;
    },
    progress: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const clientId = this.clientId();
    const value = Math.round(Math.min(100, Math.max(0, progress)) * 100) / 100;
    const body = item.kind === "movie"
      ? {
        movie: {
          ids: item.ids,
          ...(item.title === undefined ? {} : { title: item.title }),
          ...(item.year === undefined ? {} : { year: item.year }),
        },
        progress: value,
      }
      : {
        show: { ids: item.ids },
        episode: { season: item.season, number: item.episode },
        progress: value,
      };
    const response = await this.request(`${API_BASE}/scrobble/${action}`, {
      method: "POST",
      headers: this.headers(clientId, accessToken),
      body: JSON.stringify(body),
    }, signal);
    if (!response.ok) throw await this.error(response, signal);
  }
}
