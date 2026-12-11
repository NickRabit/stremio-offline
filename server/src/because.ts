import type { FetchLike } from "./debrid.js";
import { parseWatchedItemKey, type WatchedItem, type WatchedTarget } from "./watch-history.js";
import { seriesOf } from "./progress-series.js";
import type { WatchedMarker } from "./store.js";
import {
  tmdbExternalIdResult,
  tmdbIdOf,
  tmdbImage,
  tmdbRecommendations,
  type TmdbConfig,
} from "./tmdb.js";

const SOURCE_WINDOW_MS = 14 * 24 * 60 * 60_000;
const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_FAILURE_TTL_MS = 10 * 60_000;
const DEFAULT_LIMIT = 200;
const RECOMMENDATION_LIMIT = 20;
const RECOMMENDATION_CONCURRENCY = 4;

export interface BecauseSource {
  type: "movie" | "series";
  id: string;
  at: string;
}

export interface BecauseTitle {
  type: "movie" | "series";
  id: string;
  name: string;
  year?: string;
  poster?: string;
}

export interface BecauseResult {
  sourceName: string;
  items: BecauseTitle[];
}

export interface BecauseCard extends BecauseTitle {
  kind: "list-title";
  key: string;
  title: string;
  available: Array<"local">;
}

interface CacheEntry {
  at: number;
  result: BecauseResult | null;
  /** A list that came out short because a lookup failed is kept only as long as a failure. */
  short: boolean;
}

interface Built { result: BecauseResult | null; short: boolean }

const timeOf = (value: unknown): number | undefined => {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
};

/** The three most recently finished movies and series from the viewer's personal maps. */
export function becauseSources(
  watchedTitles: Record<string, unknown>,
  markers: Record<string, WatchedMarker>,
  now: number,
  watchedItems: Readonly<Record<string, WatchedItem>> = {},
): BecauseSource[] {
  const cutoff = now - SOURCE_WINDOW_MS;
  // One source per title, at its latest finish; a film marked unwatched by hand is no source at all.
  const latest = new Map<string, BecauseSource>();
  const unwatchedFilms = new Set<string>();
  const add = (type: BecauseSource["type"], id: string, at: number | undefined) => {
    if (at === undefined || at < cutoff || at > now) return;
    const key = `${type}:${id}`;
    const previous = latest.get(key);
    const iso = new Date(at).toISOString();
    if (!previous || previous.at < iso) latest.set(key, { type, id, at: iso });
  };
  for (const [key, value] of Object.entries(watchedTitles)) {
    const id = /^movie:(tt\d+)$/.exec(key)?.[1];
    if (id) add("movie", id, timeOf((value as { finishedAt?: unknown } | null)?.finishedAt));
  }
  for (const [id, marker] of Object.entries(markers)) {
    if (/^tt\d+$/.test(id)) add("series", id, timeOf(marker.updatedAt));
  }
  for (const [key, item] of Object.entries(watchedItems)) {
    let target: WatchedTarget;
    try { target = parseWatchedItemKey(key); } catch { continue; }
    if (!/^tt\d+$/.test(target.titleId)) continue;
    if (target.kind === "movie" && item.played === 0) unwatchedFilms.add(target.titleId);
    if (item.played === 1) add(target.kind === "movie" ? "movie" : "series", target.titleId, timeOf(item.lastPlayed));
  }
  const sources = [...latest.values()].filter((source) => source.type !== "movie" || !unwatchedFilms.has(source.id));
  return sources
    .sort((left, right) => right.at.localeCompare(left.at) || left.type.localeCompare(right.type) || left.id.localeCompare(right.id))
    .slice(0, 3);
}

const yearOf = (date: string | undefined): string | undefined => {
  const year = date?.slice(0, 4);
  return year && /^(19|20)\d{2}$/.test(year) ? year : undefined;
};

async function buildRecommendations(
  source: BecauseSource,
  config: TmdbConfig,
  fetchImpl?: FetchLike,
): Promise<Built> {
  const tmdbId = await tmdbIdOf(source.type, source.id, config, fetchImpl);
  if (!tmdbId) return { result: null, short: true };
  const recommendations = await tmdbRecommendations(source.type, tmdbId, config, fetchImpl);
  if (recommendations.status !== "ok") return { result: null, short: true };

  const items: Array<BecauseTitle | undefined> = new Array(recommendations.items.length);
  let next = 0;
  let resolved = 0;
  let failed = false;
  const worker = async () => {
    for (;;) {
      if (resolved >= RECOMMENDATION_LIMIT) return;
      const index = next++;
      const recommendation = recommendations.items[index];
      if (!recommendation) return;
      const imdb = await tmdbExternalIdResult(source.type, recommendation.tmdbId, config, fetchImpl);
      if (imdb.status === "failed") { failed = true; continue; }
      if (imdb.status !== "found" || resolved >= RECOMMENDATION_LIMIT) continue;
      resolved += 1;
      const poster = tmdbImage(recommendation.posterPath, "w342");
      const year = yearOf(recommendation.date);
      items[index] = {
        type: source.type,
        id: imdb.imdb,
        name: recommendation.name,
        ...(year ? { year } : {}),
        ...(poster ? { poster } : {}),
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECOMMENDATION_CONCURRENCY, recommendations.items.length) }, worker));
  // One lookup that failed costs that card, not the row: the others are still good. The list is
  // only kept briefly then, so the next build can fill the gap once TMDB answers again.
  const found = items.filter((item): item is BecauseTitle => item !== undefined);
  if (failed && found.length === 0) return { result: null, short: true };
  return { result: { sourceName: recommendations.name, items: found }, short: failed && resolved < RECOMMENDATION_LIMIT };
}

/** The built recommendation lists, shared by concurrent callers of one title and language. */
export class BecauseCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<BecauseResult | null>>();
  private readonly clock: () => number;
  private readonly ttlMs: number;
  private readonly failureTtlMs: number;
  private readonly limit: number;

  constructor(options: { now?: () => number; ttlMs?: number; failureTtlMs?: number; limit?: number } = {}) {
    this.clock = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.failureTtlMs = options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
    this.limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
  }

  /** The cached or in-flight build for this source, starting one when there is none. */
  get(source: BecauseSource, config: TmdbConfig, fetchImpl?: FetchLike): Promise<BecauseResult | null> {
    const key = `${source.type}:${source.id}:${config.language}`;
    const remembered = this.entries.get(key);
    if (remembered) {
      const ttl = remembered.short ? this.failureTtlMs : this.ttlMs;
      if (this.clock() - remembered.at < ttl) return Promise.resolve(remembered.result);
      this.entries.delete(key);
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const build = buildRecommendations(source, config, fetchImpl)
      .catch((): Built => ({ result: null, short: true }))
      .then(({ result, short }) => {
        this.remember(key, result, short);
        return result;
      })
      .finally(() => { this.inFlight.delete(key); });
    this.inFlight.set(key, build);
    return build;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  private remember(key: string, result: BecauseResult | null, short: boolean): void {
    this.entries.delete(key);
    this.entries.set(key, { at: this.clock(), result, short });
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
    }
  }
}

/** Drops titles this viewer should not be recommended, then puts local copies first. */
export function becauseCards(
  result: BecauseResult,
  source: BecauseSource,
  exclude: { watched: ReadonlySet<string>; series: ReadonlySet<string>; progress: ReadonlySet<string> },
  localTitles: ReadonlyMap<string, string>,
  limit: number,
): BecauseCard[] {
  const startedSeries = new Set(exclude.series);
  for (const key of exclude.progress) {
    const series = seriesOf(key, { title: "" });
    if (series) startedSeries.add(series.id);
  }
  const sourceKey = `${source.type}:${source.id}`;
  const cards = result.items.flatMap((item): BecauseCard[] => {
    const key = `${item.type}:${item.id}`;
    if (key === sourceKey || exclude.watched.has(key) || exclude.progress.has(key)) return [];
    if (item.type === "series" && startedSeries.has(item.id)) return [];
    const local = localTitles.has(key);
    return [{
      ...item,
      kind: "list-title",
      key: `because:${item.type}:${item.id}`,
      title: item.name,
      available: local ? ["local"] : [],
    }];
  });
  const copied = [...cards.filter((card) => localTitles.has(`${card.type}:${card.id}`)), ...cards.filter((card) => !localTitles.has(`${card.type}:${card.id}`))];
  return copied.slice(0, Math.max(0, limit));
}
