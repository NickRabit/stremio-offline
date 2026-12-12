import type { FetchLike } from "../debrid.js";
import { guardedFetch } from "../outbound.js";
import { readLimitedBody, ResponseTooLargeError } from "../response-body.js";
import type { OutboxEntry, TrackerTokens } from "./types.js";

const AUTH_BASE = "https://auth.trakt.tv";
const API_BASE = "https://api.trakt.tv";
const MAX_JSON_BYTES = 256 * 1024;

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

  private async json(response: Response, signal?: AbortSignal): Promise<unknown> {
    try {
      const bytes = await readLimitedBody(response, MAX_JSON_BYTES, signal);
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

  async addHistory(
    accessToken: string,
    entries: readonly OutboxEntry[],
    signal?: AbortSignal,
  ): Promise<{ added: number; notFound: number }> {
    const clientId = this.clientId();
    const movies: Array<{ ids: OutboxEntry["ids"]; watched_at: string }> = [];
    const shows = new Map<string, {
      ids: OutboxEntry["ids"];
      seasons: Map<number, Array<{ number: number; watched_at: string }>>;
    }>();
    for (const entry of entries) {
      if (entry.kind === "movie") {
        movies.push({ ids: entry.ids, watched_at: entry.watchedAt });
        continue;
      }
      const key = JSON.stringify(entry.ids);
      let show = shows.get(key);
      if (!show) {
        show = { ids: entry.ids, seasons: new Map() };
        shows.set(key, show);
      }
      const episodes = show.seasons.get(entry.season) ?? [];
      episodes.push({ number: entry.episode, watched_at: entry.watchedAt });
      show.seasons.set(entry.season, episodes);
    }
    const body = {
      movies,
      shows: [...shows.values()].map((show) => ({
        ids: show.ids,
        seasons: [...show.seasons.entries()].map(([number, episodes]) => ({ number, episodes })),
      })),
    };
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
}
